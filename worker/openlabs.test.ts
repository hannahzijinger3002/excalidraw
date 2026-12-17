import { afterEach, describe, expect, it, vi } from "vitest";

import { getExitCode, openlabsFetch } from "./openlabs";

import worker from "./index";

vi.mock("./board-store", () => ({
  BoardStore: class BoardStore {},
}));

// 明显虚构的测试占位值。
const API_BASE = "https://openlabs.example.test";
const TEST_TOKEN = "test-openlabs-token-000";
// 运行时拼接，避免源码中出现 plk_ 前缀字面量。
const PLK_TOKEN = ["plk_", "testplaceholder", "0".repeat(40)].join("");

type Env = Parameters<typeof worker.fetch>[1];

const makeEnv = (overrides: Record<string, unknown> = {}): Env =>
  ({
    ASSETS: { fetch: async () => new Response("assets") },
    BOARD_STORE: {},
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
  authorization?: string;
}

const commandOf = (call: RecordedCall): string =>
  typeof call.body?.command === "string" ? call.body.command : "";

const stubFetch = (
  handler: (call: RecordedCall) => Response | Promise<Response>,
) => {
  const calls: RecordedCall[] = [];
  const mock = vi.fn(async (input: unknown, init?: RequestInit) => {
    const headers = new Headers(init?.headers ?? {});
    const call: RecordedCall = {
      url: String(input),
      method: init?.method,
      body: init?.body
        ? (JSON.parse(String(init.body)) as Record<string, unknown>)
        : undefined,
      authorization: headers.get("Authorization") ?? undefined,
    };
    calls.push(call);
    return handler(call);
  });
  vi.stubGlobal("fetch", mock);
  return { mock, calls };
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("getExitCode", () => {
  it("exitCode 保持原值（含 0）", () => {
    expect(getExitCode({ exitCode: 3 })).toBe(3);
    expect(getExitCode({ exitCode: 0 })).toBe(0);
  });

  it("仅返回 exit_code 时正确归一", () => {
    expect(getExitCode({ exit_code: 2 })).toBe(2);
  });

  it("exitCode 为 null 时回退 exit_code；都缺省时为 null", () => {
    expect(getExitCode({ exitCode: null, exit_code: 7 })).toBe(7);
    expect(getExitCode({})).toBeNull();
    expect(getExitCode({ exitCode: null, exit_code: null })).toBeNull();
  });
});

describe("openlabsFetch", () => {
  it("成功路径保持请求方法、路径与关键 body", async () => {
    const { calls } = stubFetch(() =>
      jsonResponse({ sandbox: { state: "started" } }),
    );

    const result = await openlabsFetch<{ sandbox: { state?: string } }>(
      API_BASE,
      TEST_TOKEN,
      "POST",
      "/sandbox/exec",
      { command: "echo hi", timeout: 10 },
    );

    expect(result).toEqual({ sandbox: { state: "started" } });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`${API_BASE}/sandbox/exec`);
    expect(calls[0].method).toBe("POST");
    expect(calls[0].body).toEqual({ command: "echo hi", timeout: 10 });
    expect(calls[0].authorization).toBe(`Bearer ${TEST_TOKEN}`);
  });

  const statusCases: Array<[number, number, string]> = [
    [401, 502, "OPENLABS_AUTH_FAILED"],
    [404, 502, "OPENLABS_NOT_FOUND"],
    [409, 409, "OPENLABS_CONFLICT"],
    [429, 429, "OPENLABS_RATE_LIMITED"],
    [500, 502, "OPENLABS_UPSTREAM_ERROR"],
    [503, 503, "OPENLABS_UNAVAILABLE"],
  ];

  it.each(statusCases)(
    "HTTP %i 映射为既有安全错误码 %s",
    async (upstreamStatus, expectedStatus, expectedCode) => {
      stubFetch(() =>
        jsonResponse({ error: "upstream exploded" }, upstreamStatus),
      );

      const error: unknown = await openlabsFetch(
        API_BASE,
        TEST_TOKEN,
        "GET",
        "/sandbox",
      ).catch((cause: unknown) => cause);

      expect(error).toBeInstanceOf(Error);
      expect(error).toMatchObject({
        status: expectedStatus,
        code: expectedCode,
      });
      expect(String((error as Error).message)).not.toContain(
        "upstream exploded",
      );
    },
  );

  it("非法 JSON 响应映射为 OPENLABS_INVALID_RESPONSE", async () => {
    stubFetch(() => new Response("not json", { status: 200 }));

    const error: unknown = await openlabsFetch(
      API_BASE,
      TEST_TOKEN,
      "GET",
      "/sandbox",
    ).catch((cause: unknown) => cause);

    expect(error).toMatchObject({
      status: 502,
      code: "OPENLABS_INVALID_RESPONSE",
    });
  });

  it("网络异常映射为 502 OPENLABS_UPSTREAM_ERROR，不带上游原文", async () => {
    stubFetch(() => {
      throw new TypeError("mock network failure");
    });

    const error: unknown = await openlabsFetch(
      API_BASE,
      TEST_TOKEN,
      "GET",
      "/sandbox",
    ).catch((cause: unknown) => cause);

    expect(error).toMatchObject({
      status: 502,
      code: "OPENLABS_UPSTREAM_ERROR",
    });
    expect(String((error as Error).message)).not.toContain(
      "mock network failure",
    );
  });
});

describe("/api/vscode 现有行为", () => {
  const makeVscodeRequest = () =>
    new Request("https://excalidraw.test/api/vscode", { method: "POST" });

  it("缺少 OPENLABS_TOKEN 时 fail closed：500 SERVER_CONFIG_ERROR，零 fetch", async () => {
    const { calls } = stubFetch(() => {
      throw new Error("must not fetch");
    });

    const response = await worker.fetch(makeVscodeRequest(), makeEnv());

    expect(response.status).toBe(500);
    const payload = await response.json();
    expect(payload.code).toBe("SERVER_CONFIG_ERROR");
    expect(calls).toHaveLength(0);
  });

  it("非法 OPENLABS_TOKEN（非 plk_ 前缀）时 fail closed：500，零 fetch", async () => {
    const { calls } = stubFetch(() => {
      throw new Error("must not fetch");
    });

    const response = await worker.fetch(
      makeVscodeRequest(),
      makeEnv({ OPENLABS_TOKEN: "definitely-not-a-plk-token" }),
    );

    expect(response.status).toBe(500);
    const payload = await response.json();
    expect(payload.code).toBe("SERVER_CONFIG_ERROR");
    expect(calls).toHaveLength(0);
  });

  it("成功路径保持方法、路径与关键 body 序列，响应不含 Token", async () => {
    const { calls } = stubFetch((call) => {
      if (call.url === `${API_BASE}/sandbox` && call.method === "GET") {
        return jsonResponse({ sandbox: { state: "started" } });
      }
      if (call.url.endsWith("/sandbox/exec")) {
        if (commandOf(call).includes("curl -fsS -o /dev/null")) {
          return jsonResponse({ exitCode: 0 });
        }
        return jsonResponse({ exitCode: 0 });
      }
      if (call.url.endsWith("/sandbox/preview")) {
        return jsonResponse({
          url: "https://vscode-preview.example.test/p/fake",
          expiresAt: 1893456000,
        });
      }
      return jsonResponse({ error: "unexpected" }, 404);
    });

    const response = await worker.fetch(
      makeVscodeRequest(),
      makeEnv({ OPENLABS_TOKEN: PLK_TOKEN, OPENLABS_API_URL: API_BASE }),
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const payload = await response.json();
    expect(payload).toEqual({
      url: "https://vscode-preview.example.test/p/fake",
      expiresAt: 1893456000,
    });

    expect(calls[0].method).toBe("GET");
    expect(calls[0].url).toBe(`${API_BASE}/sandbox`);
    expect(calls[0].authorization).toBe(`Bearer ${PLK_TOKEN}`);

    const execCalls = calls.filter((call) =>
      call.url.endsWith("/sandbox/exec"),
    );
    expect(execCalls.length).toBeGreaterThanOrEqual(2);
    const installCall = execCalls.find((call) =>
      commandOf(call).includes("code-server-"),
    );
    expect(installCall ? commandOf(installCall) : "").toContain("code-server-");
    const probeCalls = execCalls.filter((call) =>
      commandOf(call).includes("curl -fsS -o /dev/null"),
    );
    expect(probeCalls.length).toBeGreaterThanOrEqual(1);

    const previewCall = calls.find((call) =>
      call.url.endsWith("/sandbox/preview"),
    );
    expect(previewCall?.method).toBe("POST");
    expect(previewCall?.body).toEqual({ port: 8080 });

    expect(JSON.stringify(payload)).not.toContain(PLK_TOKEN);
  });

  it("preview 校验失败时返回 502 OPENLABS_INVALID_RESPONSE，不含 Token", async () => {
    stubFetch((call) => {
      if (call.url.endsWith("/sandbox") && call.method === "GET") {
        return jsonResponse({ sandbox: { state: "started" } });
      }
      if (call.url.endsWith("/sandbox/exec")) {
        return jsonResponse({ exitCode: 0 });
      }
      if (call.url.endsWith("/sandbox/preview")) {
        return jsonResponse({
          url: "http://insecure.example.test/x",
          expiresAt: 1893456000,
        });
      }
      return jsonResponse({ error: "unexpected" }, 404);
    });

    const response = await worker.fetch(
      makeVscodeRequest(),
      makeEnv({ OPENLABS_TOKEN: PLK_TOKEN, OPENLABS_API_URL: API_BASE }),
    );

    expect(response.status).toBe(502);
    const payload = await response.json();
    expect(payload.code).toBe("OPENLABS_INVALID_RESPONSE");
    expect(JSON.stringify(payload)).not.toContain(PLK_TOKEN);
  });
});
