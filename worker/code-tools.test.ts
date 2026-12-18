import { LATEST_PROTOCOL_VERSION } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it, vi } from "vitest";

import worker from "./index";

vi.mock("./board-store", () => ({
  BoardStore: class BoardStore {},
}));

// 明显虚构的测试占位值（运行时拼接避免 plk_ 字面量）。
const API_BASE = "https://openlabs.example.test";
const TEST_MCP_KEY = "test-mcp-key-abc";
const PLK_TOKEN = ["plk_", "testplaceholder", "0".repeat(40)].join("");

type Env = Parameters<typeof worker.fetch>[1];

const makeEnv = (overrides: Record<string, unknown> = {}): Env =>
  ({
    ASSETS: { fetch: async () => new Response("assets") },
    BOARD_STORE: {},
    MCP_KEY: TEST_MCP_KEY,
    OPENLABS_TOKEN: PLK_TOKEN,
    OPENLABS_API_URL: API_BASE,
    ...overrides,
  } as unknown as Env);

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

interface RecordedCall {
  url: string;
  method?: string;
  body?: Record<string, unknown>;
}

const commandOf = (call: RecordedCall): string =>
  typeof call.body?.command === "string" ? call.body.command : "";

const defaultExec = () => jsonResponse({ exitCode: 0, output: "" });

// 沙箱已启动：GET /sandbox 直接 started，exec 由 execHandler 处理。
const readySandbox =
  (
    execHandler: (
      call: RecordedCall,
    ) => Response | Promise<Response> = defaultExec,
  ) =>
  (call: RecordedCall) => {
    if (call.url.endsWith("/sandbox") && call.body === undefined) {
      return jsonResponse({ sandbox: { state: "started" } });
    }
    return execHandler(call);
  };

const stubOpenLabs = (
  handler: (call: RecordedCall) => Response | Promise<Response>,
) => {
  const calls: RecordedCall[] = [];
  const mock = vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    if (!url.startsWith(API_BASE)) {
      throw new Error(`unexpected fetch: ${url}`);
    }
    const call: RecordedCall = {
      url,
      method: init?.method,
      body: init?.body
        ? (JSON.parse(String(init.body)) as Record<string, unknown>)
        : undefined,
    };
    calls.push(call);
    return handler(call);
  });
  vi.stubGlobal("fetch", mock);
  return { mock, calls };
};

const base64BlobOf = (command: string): string => {
  const match = /'([A-Za-z0-9+/=]+)'\s*\|\s*base64 -d/.exec(command);
  if (!match) {
    throw new Error("no base64 blob in command");
  }
  return match[1];
};

const decodeBase64 = (blob: string): string =>
  Buffer.from(blob, "base64").toString("utf8");

let rpcId = 0;

const mcpPost = (env: Env, payload: unknown) =>
  worker.fetch(
    new Request("https://excalidraw.test/api/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${TEST_MCP_KEY}`,
      },
      body: JSON.stringify(payload),
    }),
    env,
  );

const rpc = async (
  env: Env,
  method: string,
  params?: Record<string, unknown>,
) => {
  const response = await mcpPost(env, {
    jsonrpc: "2.0",
    id: ++rpcId,
    method,
    params,
  });
  const payload = await response.json();
  return { response, payload };
};

interface ToolOutcome {
  transportError: boolean;
  isError: boolean;
  content: Record<string, unknown>;
}

// JSON-RPC error 与 tools/call result 分开处理，不直接解引用 payload.result。
const callTool = async (
  env: Env,
  name: string,
  args: Record<string, unknown>,
): Promise<ToolOutcome> => {
  const { payload } = await rpc(env, "tools/call", { name, arguments: args });
  if (payload?.error) {
    return {
      transportError: true,
      isError: true,
      content: payload.error as Record<string, unknown>,
    };
  }
  const result = payload?.result ?? {};
  const text = Array.isArray(result.content)
    ? result.content[0]?.text ?? "{}"
    : "{}";
  const isError = result.isError === true;
  let content: Record<string, unknown>;
  try {
    content = JSON.parse(String(text)) as Record<string, unknown>;
  } catch (parseError) {
    if (!isError) {
      throw parseError;
    }
    content = {};
  }
  return {
    transportError: false,
    isError,
    content,
  };
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("MCP 代码工具接入", () => {
  it("tools/list 同时包含四个代码工具与三个既有白板工具", async () => {
    const init = await rpc(makeEnv(), "initialize", {
      protocolVersion: LATEST_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "test", version: "0.0.1" },
    });
    expect(init.payload.result.protocolVersion).toBeDefined();

    const list = await rpc(makeEnv(), "tools/list");
    const names = list.payload.result.tools.map(
      (tool: { name: string }) => tool.name,
    );
    expect(names).toEqual(
      expect.arrayContaining([
        "board_read",
        "board_write",
        "board_layout",
        "editor_setup",
        "code_write",
        "code_open",
        "code_run",
      ]),
    );
    expect(names).toHaveLength(7);
  });

  it.each([
    ["缺失", null],
    ["错误", "wrong-key"],
  ])(
    "未带或错误 MCP_KEY（%s）时 /api/mcp 仍 401，代码工具无旁路",
    async (_label, key) => {
      const response = await worker.fetch(
        new Request("https://excalidraw.test/api/mcp", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
            ...(key !== null ? { Authorization: `Bearer ${key}` } : {}),
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: ++rpcId,
            method: "tools/list",
          }),
        }),
        makeEnv(),
      );
      expect(response.status).toBe(401);
    },
  );

  it.each([
    ["绝对路径", "/etc/passwd"],
    [".. 段", "a/../b.py"],
    ["反斜杠", "a\\b.py"],
    ["控制字符", "a\tb.py"],
    ["末尾斜杠", "demo/"],
    ["空路径段", "a//b.py"],
    ["~ 前缀", "~/x.py"],
    ["空字符串", ""],
  ])("code_write 拒绝%：%s", async (_label, path) => {
    const { calls } = stubOpenLabs(defaultExec);
    const outcome = await callTool(makeEnv(), "code_write", {
      path,
      content: "x",
    });
    expect(outcome.transportError || outcome.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it("拒绝未知字段、超长 content、超长 path 与非法 timeoutMs", async () => {
    stubOpenLabs(defaultExec);

    const unknownField = await callTool(makeEnv(), "editor_setup", {
      surprise: 1,
    });
    expect(unknownField.transportError || unknownField.isError).toBe(true);

    const longContent = await callTool(makeEnv(), "code_write", {
      path: "fib.py",
      content: "x".repeat(100_001),
    });
    expect(longContent.transportError || longContent.isError).toBe(true);

    const longPath = await callTool(makeEnv(), "code_write", {
      path: `${"a".repeat(199)}/b.py`,
      content: "x",
    });
    expect(longPath.transportError || longPath.isError).toBe(true);

    for (const timeoutMs of [500, 70_000, 1.5]) {
      const badTimeout = await callTool(makeEnv(), "code_run", {
        command: "ls",
        timeoutMs,
      });
      expect(badTimeout.transportError || badTimeout.isError).toBe(true);
    }

    const emptyCommand = await callTool(makeEnv(), "code_run", {
      command: "",
    });
    expect(emptyCommand.transportError || emptyCommand.isError).toBe(true);
  });

  it("fib.py 与 demo/primes.py 是合法路径", async () => {
    const { calls } = stubOpenLabs(defaultExec);
    for (const path of ["fib.py", "demo/primes.py"]) {
      const outcome = await callTool(makeEnv(), "code_write", {
        path,
        content: "print(1)\n",
      });
      expect(outcome.content.ok).toBe(true);
    }
    expect(calls.length).toBeGreaterThan(0);
  });
});

describe("editor_setup", () => {
  it("幂等执行完整步骤、settings 经 python3 - 合并、不调用 preview", async () => {
    const { calls } = stubOpenLabs(
      readySandbox((call) => {
        if (commandOf(call).includes("python3 -")) {
          return jsonResponse({ exitCode: 0, output: "SETTINGS_OK" });
        }
        return defaultExec();
      }),
    );

    for (let attempt = 0; attempt < 2; attempt++) {
      const outcome = await callTool(makeEnv(), "editor_setup", {});
      expect(outcome.content).toEqual({ ok: true });
    }

    const commands = calls.map(commandOf);
    const settingsCommand = commands.find(
      (command) =>
        command.includes("base64 -d | python3 -") && !command.includes("tee"),
    );
    expect(settingsCommand).toBeDefined();
    expect(settingsCommand).not.toContain("/tmp/.mcp-settings.py");
    const script = decodeBase64(base64BlobOf(settingsCommand ?? ""));
    expect(script).toContain("json.load");
    expect(script).toContain("isinstance(parsed, dict)");
    expect(script).toContain("terminal.integrated.defaultProfile.linux");
    expect(script).toContain('"main"');
    expect(script).toContain("SETTINGS_OK");
    expect(script).toContain("INVALID_SETTINGS");

    expect(commands.some((c) => c.includes("apt-get install -y tmux"))).toBe(
      true,
    );
    expect(
      commands.some((c) => c.includes("tmux new-session -d -s main")),
    ).toBe(true);
    expect(commands.some((c) => c.includes('mkdir -p "$HOME/project"'))).toBe(
      true,
    );
    expect(calls.some((call) => call.url.endsWith("/sandbox/preview"))).toBe(
      false,
    );
  });

  it("settings 脚本退出码非 0 时返回固定安全错误，不静默覆盖", async () => {
    const { calls } = stubOpenLabs(
      readySandbox((call) => {
        if (commandOf(call).includes("python3 -")) {
          return jsonResponse({ exitCode: 2, output: "INVALID_SETTINGS" });
        }
        return defaultExec();
      }),
    );

    const outcome = await callTool(makeEnv(), "editor_setup", {});
    expect(outcome.content).toEqual({
      ok: false,
      code: "EDITOR_SETUP_FAILED",
      message: "Failed to set up the editor environment",
    });
    expect(calls.some((call) => call.url.endsWith("/sandbox/preview"))).toBe(
      false,
    );
  });
});

describe("code_write", () => {
  it("服务端 base64、父目录、双引号 $HOME 目标、退出码检查", async () => {
    const { calls } = stubOpenLabs(defaultExec);
    const content = "def fib(n):\n    return n\n";
    const outcome = await callTool(makeEnv(), "code_write", {
      path: "demo/primes.py",
      content,
    });
    expect(outcome.content).toEqual({ ok: true });

    const command = commandOf(calls[calls.length - 1]);
    expect(command).toContain('mkdir -p "$HOME/project/demo"');
    expect(command).toContain('> "$HOME/project/demo/primes.py"');
    expect(command).not.toContain("'$HOME/");
    expect(command).not.toContain("\n");
    expect(decodeBase64(base64BlobOf(command))).toBe(content);
    expect(command).not.toContain("def fib");
  });

  it("无父目录时直接写到 $HOME/project 根", async () => {
    const { calls } = stubOpenLabs(defaultExec);
    const outcome = await callTool(makeEnv(), "code_write", {
      path: "fib.py",
      content: "x",
    });
    expect(outcome.content).toEqual({ ok: true });
    const command = commandOf(calls[calls.length - 1]);
    expect(command).toContain('mkdir -p "$HOME/project"');
    expect(command).toContain('> "$HOME/project/fib.py"');
  });

  it("退出码非 0 返回 CODE_WRITE_FAILED 固定错误", async () => {
    stubOpenLabs(() => jsonResponse({ exitCode: 1, output: "disk full" }));
    const outcome = await callTool(makeEnv(), "code_write", {
      path: "fib.py",
      content: "x",
    });
    expect(outcome.content).toEqual({
      ok: false,
      code: "CODE_WRITE_FAILED",
      message: "Failed to write the file",
    });
  });
});

describe("code_open", () => {
  it("最新 socket、--reuse-window、既有 code-server bin、双引号 $HOME 目标", async () => {
    const { calls } = stubOpenLabs(defaultExec);
    const outcome = await callTool(makeEnv(), "code_open", { path: "fib.py" });
    expect(outcome.content).toEqual({ ok: true });

    const command = commandOf(calls[calls.length - 1]);
    expect(command).toContain("ls -1t /tmp/vscode-ipc-*.sock");
    expect(command).toContain("head -n 1");
    expect(command).toContain("VSCODE_IPC_HOOK_CLI=");
    expect(command).toContain("--reuse-window");
    expect(command).toContain(
      "code-server-4.146.0-linux-amd64/bin/code-server",
    );
    expect(command).toContain('"$HOME/project/fib.py"');
    expect(command).not.toContain("'$HOME/");
    expect(calls.some((call) => call.url.endsWith("/sandbox/preview"))).toBe(
      false,
    );
  });

  it("无 socket（退出码 3）返回固定安全错误", async () => {
    stubOpenLabs(() => jsonResponse({ exitCode: 3, output: "" }));
    const outcome = await callTool(makeEnv(), "code_open", { path: "fib.py" });
    expect(outcome.content).toEqual({
      ok: false,
      code: "CODE_OPEN_FAILED",
      message: "Failed to open the file in the editor",
    });
  });
});

describe("code_run", () => {
  it("tmux main + 子 shell + tee + PIPESTATUS：完成返回 runId、退出码与输出", async () => {
    const probeCounts = new Map<string, number>();
    let runId = "";

    const { calls } = stubOpenLabs((call) => {
      const command = commandOf(call);
      if (command.includes("base64 -d > ") && command.includes(".sh")) {
        runId = /\/\.mcp-runs\/([^/]+)\.sh/.exec(command)?.[1] ?? "";
        return defaultExec();
      }
      if (command.startsWith("tmux send-keys")) {
        return defaultExec();
      }
      if (command.includes(".exit")) {
        const count = (probeCounts.get("exit") ?? 0) + 1;
        probeCounts.set("exit", count);
        return jsonResponse({ exitCode: 0, output: count >= 2 ? "0" : "" });
      }
      if (command.includes(".log")) {
        return jsonResponse({
          exitCode: 0,
          output: "1 1 2 3 5",
          stdout: "1 1 2 3 5",
        });
      }
      return defaultExec();
    });

    const outcome = await callTool(makeEnv(), "code_run", {
      command: "python3 fib.py",
    });
    expect(outcome.content).toEqual({
      ok: true,
      finished: true,
      runId,
      exitCode: 0,
      output: "1 1 2 3 5",
    });

    const sendKeys = calls
      .map(commandOf)
      .find((c) => c.startsWith("tmux send-keys"));
    expect(sendKeys).toContain("tmux send-keys -t main");
    expect(sendKeys).toContain(`'bash "$HOME/.mcp-runs/${runId}.sh"'`);
    expect(sendKeys).toContain("Enter");

    const scriptWrite = calls
      .map(commandOf)
      .find((c) => c.includes("base64 -d > ") && c.includes(".sh"));
    expect(scriptWrite).toContain('"$HOME/.mcp-runs/');
    const script = decodeBase64(base64BlobOf(scriptWrite ?? ""));
    expect(script).toContain("#!/bin/bash");
    expect(script).toContain(
      `cd "$HOME/project" || { printf '%s' '97' > "$HOME/.mcp-runs/${runId}.exit"; exit 97; }`,
    );
    expect(script).toContain("( python3 fib.py ) 2>&1 | tee");
    expect(script).toContain(`"\${PIPESTATUS[0]}"`);
  });

  it("非零退出码原样返回，不伪装为 0；output 非空时不拼接 stdout/stderr", async () => {
    stubOpenLabs((call) => {
      const command = commandOf(call);
      if (command.includes(".exit")) {
        return jsonResponse({ exitCode: 0, output: "2" });
      }
      if (command.includes(".log")) {
        return jsonResponse({ exitCode: 0, output: "boom", stderr: "boom" });
      }
      return defaultExec();
    });

    const outcome = await callTool(makeEnv(), "code_run", {
      command: "exit 2",
    });
    expect(outcome.content).toMatchObject({
      ok: true,
      finished: true,
      exitCode: 2,
      output: "boom",
    });
  });

  it("超时返回 finished:false 与 runId，不含 exitCode（真实轮询计时，mock fetch）", async () => {
    const { calls } = stubOpenLabs(() =>
      jsonResponse({ exitCode: 0, output: "" }),
    );
    const outcome = await callTool(makeEnv(), "code_run", {
      command: "sleep 30",
      timeoutMs: 1000,
    });

    expect(outcome.content.ok).toBe(true);
    expect(outcome.content.finished).toBe(false);
    expect(typeof outcome.content.runId).toBe("string");
    expect(outcome.content.exitCode).toBeUndefined();
    expect(calls.some((call) => call.url.endsWith("/sandbox/preview"))).toBe(
      false,
    );
  }, 20_000);

  it("Secret 过滤与 32000 字符截断，output 做字符串收窄", async () => {
    stubOpenLabs((call) => {
      const command = commandOf(call);
      if (command.includes(".exit")) {
        return jsonResponse({ exitCode: 0, output: "0" });
      }
      if (command.includes(".log")) {
        return jsonResponse({
          exitCode: 0,
          output: `leak sk-abc1234567890xyz\n${"x".repeat(40_000)}`,
        });
      }
      return defaultExec();
    });

    const outcome = await callTool(makeEnv(), "code_run", { command: "ls" });
    const output =
      typeof outcome.content.output === "string" ? outcome.content.output : "";
    expect(output).toContain("[REDACTED]");
    expect(output).not.toContain("sk-abc1234567890xyz");
    expect(output.length).toBeLessThanOrEqual(32_000);
  });
});

describe("Token 与上游错误安全", () => {
  it.each([
    ["editor_setup", {}],
    ["code_write", { path: "fib.py", content: "x" }],
    ["code_open", { path: "fib.py" }],
    ["code_run", { command: "ls" }],
  ])("缺少 OPENLABS_TOKEN 时 %s fail closed 且零 fetch", async (name, args) => {
    const { calls } = stubOpenLabs(() => {
      throw new Error("must not fetch");
    });
    const outcome = await callTool(
      makeEnv({ OPENLABS_TOKEN: undefined }),
      name,
      args,
    );
    expect(outcome.content).toEqual({
      ok: false,
      code: "SERVER_CONFIG_ERROR",
      message: "Server configuration error",
    });
    expect(calls).toHaveLength(0);
  });

  it("上游 500 时不泄露上游原文与 Token", async () => {
    stubOpenLabs(() => jsonResponse({ error: "openlabs exploded" }, 500));
    const outcome = await callTool(makeEnv(), "code_write", {
      path: "fib.py",
      content: "x",
    });
    const raw = JSON.stringify(outcome.content);
    expect(outcome.content.code).toBe("OPENLABS_UPSTREAM_ERROR");
    expect(raw).not.toContain("openlabs exploded");
    expect(raw).not.toContain(PLK_TOKEN);
  });
});

// 以下为假设的兼容形状用例：仅验证 extractOutput 对可疑形状的解析
// 与轮询的严格数字匹配，不声称这些形状就是真实 OpenLabs 响应。
describe("假设的兼容形状下的轮询解析", () => {
  it("stdout 为字符串数组时仍解析出退出码", async () => {
    stubOpenLabs((call) => {
      const command = commandOf(call);
      if (command.includes(".exit")) {
        return jsonResponse({ exit_code: 0, stdout: ["2"] });
      }
      if (command.includes(".log")) {
        return jsonResponse({ exit_code: 0, stdout: "boom" });
      }
      return defaultExec();
    });

    const outcome = await callTool(makeEnv(), "code_run", {
      command: "exit 2",
    });
    expect(outcome.content).toMatchObject({
      ok: true,
      finished: true,
      exitCode: 2,
      output: "boom",
    });
  });

  it("data.output 浅层嵌套提取", async () => {
    stubOpenLabs((call) => {
      const command = commandOf(call);
      if (command.includes(".exit")) {
        return jsonResponse({ exitCode: 0, data: { output: "0" } });
      }
      if (command.includes(".log")) {
        return jsonResponse({ exitCode: 0, data: { output: "ok" } });
      }
      return defaultExec();
    });

    const outcome = await callTool(makeEnv(), "code_run", {
      command: "true",
    });
    expect(outcome.content).toMatchObject({
      ok: true,
      finished: true,
      exitCode: 0,
      output: "ok",
    });
  });

  it("非空字符串 output 的优先级与去重不回归，白名单键不再追加", async () => {
    stubOpenLabs((call) => {
      const command = commandOf(call);
      if (command.includes(".exit")) {
        return jsonResponse({ exitCode: 0, output: "0" });
      }
      if (command.includes(".log")) {
        return jsonResponse({
          exitCode: 0,
          output: "main-out",
          stdout: "main-out",
          result: "extra",
        });
      }
      return defaultExec();
    });

    const outcome = await callTool(makeEnv(), "code_run", {
      command: "true",
    });
    expect(outcome.content).toMatchObject({
      ok: true,
      finished: true,
      exitCode: 0,
      // 仅 output，不与 stdout/result 拼接
      output: "main-out",
    });
  });

  it("退出码文件内容非纯数字（如 2junk）时不误判为完成", async () => {
    stubOpenLabs((call) => {
      const command = commandOf(call);
      if (command.includes(".exit")) {
        return jsonResponse({ exitCode: 0, output: "2junk" });
      }
      return defaultExec();
    });

    const outcome = await callTool(makeEnv(), "code_run", {
      command: "whatever",
      timeoutMs: 1000,
    });
    expect(outcome.content.ok).toBe(true);
    expect(outcome.content.finished).toBe(false);
    expect(outcome.content.exitCode).toBeUndefined();
  }, 20_000);
});
