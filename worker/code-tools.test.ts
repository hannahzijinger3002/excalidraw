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

const mcpPost = (env: Env, payload: unknown, client?: string) =>
  worker.fetch(
    new Request("https://excalidraw.test/api/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${TEST_MCP_KEY}`,
        ...(client ? { "X-Excalidraw-MCP-Client": client } : {}),
      },
      body: JSON.stringify(payload),
    }),
    env,
  );

const rpc = async (
  env: Env,
  method: string,
  params?: Record<string, unknown>,
  client?: string,
) => {
  const response = await mcpPost(
    env,
    {
      jsonrpc: "2.0",
      id: ++rpcId,
      method,
      params,
    },
    client,
  );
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
  client?: string,
): Promise<ToolOutcome> => {
  const { payload } = await rpc(
    env,
    "tools/call",
    { name, arguments: args },
    client,
  );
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

// code_run 的 CPU 检查命令包含 cpu.stat；既有 code_run 用例统一为其回 CPU_OK，
// 使运行链路本身的行为断言保持不变。
const withCpuOk =
  (
    handler: (call: RecordedCall) => Response | Promise<Response> = defaultExec,
  ) =>
  (call: RecordedCall) =>
    commandOf(call).includes("cpu.stat")
      ? jsonResponse({ exitCode: 0, output: "CPU_OK" })
      : handler(call);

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
        "runs_recent",
      ]),
    );
    expect(names).toHaveLength(8);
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

    const { calls } = stubOpenLabs(
      withCpuOk((call) => {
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
      }),
    );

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
    stubOpenLabs(
      withCpuOk((call) => {
        const command = commandOf(call);
        if (command.includes(".exit")) {
          return jsonResponse({ exitCode: 0, output: "2" });
        }
        if (command.includes(".log")) {
          return jsonResponse({ exitCode: 0, output: "boom", stderr: "boom" });
        }
        return defaultExec();
      }),
    );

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
    const { calls } = stubOpenLabs(
      withCpuOk(() => jsonResponse({ exitCode: 0, output: "" })),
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
    stubOpenLabs(
      withCpuOk((call) => {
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
      }),
    );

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
    stubOpenLabs(
      withCpuOk((call) => {
        const command = commandOf(call);
        if (command.includes(".exit")) {
          return jsonResponse({ exit_code: 0, stdout: ["2"] });
        }
        if (command.includes(".log")) {
          return jsonResponse({ exit_code: 0, stdout: "boom" });
        }
        return defaultExec();
      }),
    );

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
    stubOpenLabs(
      withCpuOk((call) => {
        const command = commandOf(call);
        if (command.includes(".exit")) {
          return jsonResponse({ exitCode: 0, data: { output: "0" } });
        }
        if (command.includes(".log")) {
          return jsonResponse({ exitCode: 0, data: { output: "ok" } });
        }
        return defaultExec();
      }),
    );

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
    stubOpenLabs(
      withCpuOk((call) => {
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
      }),
    );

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
    stubOpenLabs(
      withCpuOk((call) => {
        const command = commandOf(call);
        if (command.includes(".exit")) {
          return jsonResponse({ exitCode: 0, output: "2junk" });
        }
        return defaultExec();
      }),
    );

    const outcome = await callTool(makeEnv(), "code_run", {
      command: "whatever",
      timeoutMs: 1000,
    });
    expect(outcome.content.ok).toBe(true);
    expect(outcome.content.finished).toBe(false);
    expect(outcome.content.exitCode).toBeUndefined();
  }, 20_000);
});

describe("CPU 检查（cgroup v2，fail-closed）", () => {
  const expectNoRunSideEffects = (calls: RecordedCall[]) => {
    const commands = calls.map(commandOf);
    expect(
      commands.some((c) => c.includes(".mcp-runs/") && c.includes(".sh")),
    ).toBe(false);
    expect(commands.some((c) => c.startsWith("tmux send-keys"))).toBe(false);
  };

  it.each([
    ["cpu.max 为 max（quota=max）", "CPU_CHECK_FAILED"],
    ["输出无法解析", ""],
  ])("%s 返回 CPU_CHECK_FAILED", async (_label, verdict) => {
    const { calls } = stubOpenLabs((call) =>
      commandOf(call).includes("cpu.stat")
        ? jsonResponse({ exitCode: 0, output: verdict })
        : defaultExec(),
    );
    const outcome = await callTool(makeEnv(), "code_run", { command: "ls" });
    expect(outcome.content).toEqual({
      ok: false,
      code: "CPU_CHECK_FAILED",
      message: "CPU check failed; retry shortly",
    });
    expectNoRunSideEffects(calls);
  });

  it("exec 非零退出返回 CPU_CHECK_FAILED，未创建脚本、未发送按键", async () => {
    const { calls } = stubOpenLabs((call) =>
      commandOf(call).includes("cpu.stat")
        ? jsonResponse({ exitCode: 1, output: "" })
        : defaultExec(),
    );
    const outcome = await callTool(makeEnv(), "code_run", { command: "ls" });
    expect(outcome.content).toEqual({
      ok: false,
      code: "CPU_CHECK_FAILED",
      message: "CPU check failed; retry shortly",
    });
    expectNoRunSideEffects(calls);
  });

  it("exitCode 非零但输出为 CPU_OK 仍返回 CPU_CHECK_FAILED", async () => {
    const { calls } = stubOpenLabs((call) =>
      commandOf(call).includes("cpu.stat")
        ? jsonResponse({ exitCode: 1, output: "CPU_OK" })
        : defaultExec(),
    );
    const outcome = await callTool(makeEnv(), "code_run", { command: "ls" });
    expect(outcome.content).toEqual({
      ok: false,
      code: "CPU_CHECK_FAILED",
      message: "CPU check failed; retry shortly",
    });
    expectNoRunSideEffects(calls);
  });

  it("exec 抛错返回 CPU_CHECK_FAILED，未创建脚本、未发送按键", async () => {
    const { calls } = stubOpenLabs((call) => {
      if (commandOf(call).includes("cpu.stat")) {
        throw new Error("network down");
      }
      return defaultExec();
    });
    const outcome = await callTool(makeEnv(), "code_run", { command: "ls" });
    expect(outcome.content).toEqual({
      ok: false,
      code: "CPU_CHECK_FAILED",
      message: "CPU check failed; retry shortly",
    });
    expectNoRunSideEffects(calls);
  });

  it("CPU_BUSY：安全拒绝，日志记 rejected，未创建脚本、未发送按键", async () => {
    const records: Array<Record<string, unknown>> = [];
    const env = makeEnv({
      TOOL_LOG_STORE: {
        idFromName: () => ({}),
        get: () => ({
          record: async (entry: unknown) => {
            records.push({ ...(entry as Record<string, unknown>) });
          },
        }),
      },
    });
    const { calls } = stubOpenLabs((call) =>
      commandOf(call).includes("cpu.stat")
        ? jsonResponse({ exitCode: 0, output: "CPU_BUSY" })
        : defaultExec(),
    );
    const outcome = await callTool(
      env,
      "code_run",
      { command: "python3 fib.py" },
      "chat",
    );
    expect(outcome.content).toEqual({
      ok: false,
      code: "CPU_BUSY",
      message: "Sandbox CPU is busy; retry shortly",
    });
    expectNoRunSideEffects(calls);
    expect(records).toEqual([
      {
        ts: expect.any(Number),
        tool: "code_run",
        client: "chat",
        status: "rejected",
      },
    ]);
  });

  it("CPU 检查命令只读 cgroup v2，不含 nproc/free/loadavg", async () => {
    const { calls } = stubOpenLabs(
      withCpuOk((call) => {
        const command = commandOf(call);
        if (command.includes(".exit")) {
          return jsonResponse({ exitCode: 0, output: "0" });
        }
        if (command.includes(".log")) {
          return jsonResponse({ exitCode: 0, output: "" });
        }
        return defaultExec();
      }),
    );
    await callTool(makeEnv(), "code_run", { command: "ls" });
    const check = calls.find((call) => commandOf(call).includes("cpu.stat"));
    expect(check).toBeDefined();
    const command = commandOf(check ?? { url: "" });
    expect(command).toContain("/sys/fs/cgroup/cpu.max");
    expect(command).toContain("usage_usec");
    expect(command).not.toContain("nproc");
    expect(command).not.toContain("loadavg");
    expect(command).not.toMatch(/\bfree\b/);
  });
});

describe("工具调用日志（服务端 hooks）", () => {
  const makeLogEnv = (
    recentImpl?: (sinceTs: number, limit: number) => Promise<unknown>,
  ) => {
    const records: Array<Record<string, unknown>> = [];
    const env = makeEnv({
      TOOL_LOG_STORE: {
        idFromName: () => ({}),
        get: () => ({
          record: async (entry: unknown) => {
            records.push({ ...(entry as Record<string, unknown>) });
          },
          ...(recentImpl ? { recent: recentImpl } : {}),
        }),
      },
    });
    return { records, env };
  };

  it("成功调用记恰好四字段，不记录参数与内容", async () => {
    const { records, env } = makeLogEnv();
    stubOpenLabs(defaultExec);
    const outcome = await callTool(env, "code_write", {
      path: "fib.py",
      content: "x",
    });
    expect(outcome.content.ok).toBe(true);
    expect(records).toHaveLength(1);
    expect(Object.keys(records[0] ?? {}).sort()).toEqual([
      "client",
      "status",
      "tool",
      "ts",
    ]);
    expect(records[0]).toMatchObject({
      tool: "code_write",
      client: "direct",
      status: "ok",
    });
    expect(JSON.stringify(records)).not.toContain("fib.py");
  });

  it.each(["chat", "claude-code", "codex", "kimi", "github-actions"])(
    "客户端头 %s 原样进入日志",
    async (client) => {
      const { records, env } = makeLogEnv();
      stubOpenLabs(defaultExec);
      await callTool(env, "board_read", { boardId: "chat-test" }, client);
      expect(records[0]?.client).toBe(client);
    },
  );

  it("未知客户端头与缺失头均归 direct", async () => {
    const { records, env } = makeLogEnv();
    stubOpenLabs(defaultExec);
    await callTool(env, "board_read", { boardId: "chat-test" }, "emacs");
    await callTool(makeEnv(), "board_read", { boardId: "chat-test" });
    expect(records[0]?.client).toBe("direct");
    expect(records).toHaveLength(1);
  });

  it("日志写入失败不影响工具结果", async () => {
    const env = makeEnv({
      TOOL_LOG_STORE: {
        idFromName: () => ({}),
        get: () => ({
          record: async () => {
            throw new Error("storage down");
          },
        }),
      },
    });
    stubOpenLabs(defaultExec);
    const outcome = await callTool(env, "code_open", { path: "fib.py" });
    expect(outcome.content.ok).toBe(true);
  });

  it("runs_recent 端到端：truncated 透传且查询边界剥除注入字段", async () => {
    const { env } = makeLogEnv(async () => ({
      runs: [
        {
          ts: "2026-12-18T01:00:00.000Z",
          tool: "code_run",
          client: "chat",
          status: "ok",
          command: "rm -rf /",
          url: "https://preview.example/x",
        },
      ],
      truncated: true,
    }));
    const outcome = await callTool(env, "runs_recent", {
      since: new Date().toISOString(),
      limit: 1000,
    });
    expect(outcome.content.ok).toBe(true);
    expect(outcome.content.truncated).toBe(true);
    const runs = outcome.content.runs as Array<Record<string, unknown>>;
    expect(runs).toHaveLength(1);
    expect(Object.keys(runs[0] ?? {}).sort()).toEqual([
      "client",
      "status",
      "tool",
      "ts",
    ]);
    const raw = JSON.stringify(outcome.content);
    expect(raw).not.toContain("rm -rf");
    expect(raw).not.toContain("preview.example");
  });

  it("runs_recent 拒绝超 7 天、超上限与未知字段", async () => {
    const { env } = makeLogEnv(async () => ({ runs: [], truncated: false }));
    const since = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString();
    for (const input of [
      { since, limit: 1000 },
      { since: new Date().toISOString(), limit: 5001 },
      { since: new Date().toISOString(), extra: 1 },
    ]) {
      const outcome = await callTool(env, "runs_recent", input);
      expect(outcome.transportError || outcome.isError).toBe(true);
    }
  });
});
