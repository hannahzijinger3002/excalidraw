import { describe, expect, it } from "vitest";

import { handleChatRequest } from "./chat";

import type { ChatHandlerOptions } from "./chat";

// 明显虚构的测试占位值，绝不使用真实环境变量。
const CHAT_PASSWORD = "test-chat-password-123";
const MCP_KEY = "test-mcp-key-abc";
const CHAT_API_KEY = "test-model-key-xyz";
const CHAT_MODEL = "test-model";
const CHAT_API_URL = "https://model.example.test/v1/chat/completions";
const BOARD_ID = "chat-test";

type Env = Parameters<typeof handleChatRequest>[1];

const makeEnv = (overrides: Partial<Env> = {}): Env => ({
  CHAT_PASSWORD,
  MCP_KEY,
  CHAT_API_KEY,
  CHAT_MODEL,
  CHAT_API_URL,
  ...overrides,
});

interface RecordedCall {
  url: string;
  headers: Record<string, string>;
  body: any;
}

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

const BOARD_TOOLS = [
  {
    name: "board_read",
    description: "Read board",
    inputSchema: {
      type: "object",
      properties: { boardId: { type: "string" } },
      required: ["boardId"],
    },
  },
  {
    name: "board_write",
    description: "Upsert board items",
    inputSchema: {
      type: "object",
      properties: {
        boardId: { type: "string" },
        items: { type: "array" },
      },
      required: ["boardId", "items"],
    },
  },
  {
    name: "board_layout",
    description: "Lay out board",
    inputSchema: {
      type: "object",
      properties: {
        boardId: { type: "string" },
        mode: { type: "string" },
      },
      required: ["boardId"],
    },
  },
];

const CODE_TOOLS = [
  {
    name: "editor_setup",
    description: "Set up cloud editor",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "code_write",
    description: "Write project file",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string" }, content: { type: "string" } },
      required: ["path", "content"],
    },
  },
  {
    name: "code_open",
    description: "Open file in cloud editor",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string" } },
      required: ["path"],
    },
  },
  {
    name: "code_run",
    description: "Run command in project",
    inputSchema: {
      type: "object",
      properties: {
        command: { type: "string" },
        timeoutMs: { type: "integer" },
      },
      required: ["command"],
    },
  },
];

const ALL_TOOLS = [...BOARD_TOOLS, ...CODE_TOOLS];

interface MockConfig {
  tools?: unknown[];
  onToolCall?: (name: string, args: unknown) => unknown;
  failMcpMethods?: string[];
  mcpHttpErrors?: Array<{ method: string; status: number }>;
  mcpNetworkMethods?: string[];
  modelResponses?: unknown[];
  modelStatus?: number;
  modelNetworkError?: boolean;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const createMockFetch = (config: MockConfig) => {
  const calls: RecordedCall[] = [];
  const modelResponses = [...(config.modelResponses ?? [])];

  const fetchImpl: NonNullable<ChatHandlerOptions["fetchImpl"]> = async (
    input,
    init,
  ) => {
    const url = String(input);
    const headers: Record<string, string> = {};
    new Headers(init?.headers ?? {}).forEach((value, key) => {
      headers[key] = value;
    });
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url, headers, body });

    if (url.endsWith("/api/mcp")) {
      const method: string = body?.method;
      if (config.mcpNetworkMethods?.includes(method)) {
        throw new TypeError("mock network failure");
      }
      const httpError = config.mcpHttpErrors?.find(
        (entry) => entry.method === method,
      );
      if (httpError) {
        return jsonResponse({ error: "mcp exploded" }, httpError.status);
      }
      if (config.failMcpMethods?.includes(method)) {
        return jsonResponse({
          jsonrpc: "2.0",
          id: body?.id ?? null,
          error: { code: -32000, message: "mock mcp failure" },
        });
      }
      if (method === "initialize") {
        return jsonResponse({
          jsonrpc: "2.0",
          id: body?.id,
          result: {
            protocolVersion: "2025-11-25",
            capabilities: {},
            serverInfo: { name: "excalidraw-board", version: "1.0.0" },
          },
        });
      }
      if (method === "notifications/initialized") {
        // 空通知响应：202 且无 body。
        return new Response(null, { status: 202 });
      }
      if (method === "tools/list") {
        return jsonResponse({
          jsonrpc: "2.0",
          id: body?.id,
          result: { tools: config.tools ?? ALL_TOOLS },
        });
      }
      if (method === "tools/call") {
        const value = config.onToolCall?.(
          body.params.name,
          body.params.arguments,
        ) ?? {
          ok: true,
          board: { boardId: BOARD_ID },
        };
        // 仅当 onToolCall 返回对象自带 content（如模拟 MCP .strict() 的
        // isError 结果）时原样作为 MCP result；其余返回值保持原有包装。
        const result =
          isRecord(value) && Array.isArray(value.content)
            ? value
            : { content: [{ type: "text", text: JSON.stringify(value) }] };
        return jsonResponse({
          jsonrpc: "2.0",
          id: body?.id,
          result,
        });
      }
      return jsonResponse({
        jsonrpc: "2.0",
        id: body?.id ?? null,
        error: { code: -32601, message: "method not found" },
      });
    }

    if (config.modelNetworkError) {
      throw new TypeError("mock network failure");
    }
    if (config.modelStatus && config.modelStatus >= 400) {
      return jsonResponse({ error: "model exploded" }, config.modelStatus);
    }
    const next = modelResponses.shift();
    if (next === undefined) {
      return jsonResponse({
        choices: [{ message: { role: "assistant", content: "默认回复" } }],
      });
    }
    return jsonResponse(next);
  };

  return { fetchImpl, calls };
};

interface MakeRequestOptions {
  method?: string;
  boardId?: string | null;
  password?: string | null;
  body?: unknown;
}

const makeRequest = ({
  method = "POST",
  boardId = BOARD_ID,
  password = CHAT_PASSWORD,
  body = { messages: [{ role: "user", content: "你好" }] },
}: MakeRequestOptions = {}) =>
  new Request(
    `https://excalidraw.test/api/chat${
      boardId === null ? "" : `?boardId=${encodeURIComponent(boardId)}`
    }`,
    {
      method,
      headers: {
        "Content-Type": "application/json",
        ...(password !== null ? { Authorization: `Bearer ${password}` } : {}),
      },
      ...(method === "POST" ? { body: JSON.stringify(body) } : {}),
    },
  );

const readJson = async (response: Response) => {
  const text = await response.text();
  return text ? JSON.parse(text) : null;
};

const expectNoStore = (response: Response) =>
  expect(response.headers.get("Cache-Control")).toBe("no-store");

const expectNoSecrets = (raw: string) => {
  expect(raw).not.toContain(CHAT_PASSWORD);
  expect(raw).not.toContain(MCP_KEY);
  expect(raw).not.toContain(CHAT_API_KEY);
};

const mcpCallsOf = (calls: RecordedCall[]) =>
  calls.filter((call) => call.url.endsWith("/api/mcp"));

const modelCallsOf = (calls: RecordedCall[]) =>
  calls.filter((call) => call.url === CHAT_API_URL);

const textReply = (content: string) => ({
  choices: [{ message: { role: "assistant", content } }],
});

const toolCallReply = (
  calls: Array<{ id: string; name: string; args: unknown }>,
) => ({
  choices: [
    {
      message: {
        role: "assistant",
        content: null,
        tool_calls: calls.map((call) => ({
          id: call.id,
          type: "function",
          function: { name: call.name, arguments: JSON.stringify(call.args) },
        })),
      },
    },
  ],
});

describe("handleChatRequest", () => {
  it("GET 返回 405（Allow: POST），不发起任何 fetch", async () => {
    const { fetchImpl, calls } = createMockFetch({});
    const response = await handleChatRequest(
      makeRequest({ method: "GET" }),
      makeEnv(),
      { fetchImpl },
    );
    expect(response.status).toBe(405);
    expect(response.headers.get("Allow")).toBe("POST");
    expectNoStore(response);
    expect(calls).toHaveLength(0);
  });

  it("CHAT_PASSWORD 未配置返回 503 CHAT_NOT_CONFIGURED，0 次 fetch", async () => {
    const { fetchImpl, calls } = createMockFetch({});
    const response = await handleChatRequest(
      makeRequest(),
      makeEnv({ CHAT_PASSWORD: undefined }),
      { fetchImpl },
    );
    expect(response.status).toBe(503);
    const payload = await readJson(response);
    expect(payload.code).toBe("CHAT_NOT_CONFIGURED");
    expectNoStore(response);
    expect(calls).toHaveLength(0);
  });

  it.each<[string, string | null]>([
    ["缺失密码", null],
    ["错误密码", "wrong-password"],
  ])(
    "%s返回 401（WWW-Authenticate: Bearer），0 次 fetch",
    async (_label, password) => {
      const { fetchImpl, calls } = createMockFetch({});
      const response = await handleChatRequest(
        makeRequest({ password }),
        makeEnv(),
        { fetchImpl },
      );
      expect(response.status).toBe(401);
      expect(response.headers.get("WWW-Authenticate")).toBe("Bearer");
      const payload = await readJson(response);
      expect(payload.diagnostic).toBeUndefined();
      expectNoStore(response);
      expect(calls).toHaveLength(0);
    },
  );

  it.each<[string, string | null]>([
    ["缺失 boardId", null],
    ["非法 boardId", "bad board!"],
  ])("%s返回 400，0 次 fetch", async (_label, boardId) => {
    const { fetchImpl, calls } = createMockFetch({});
    const response = await handleChatRequest(
      makeRequest({ boardId }),
      makeEnv(),
      { fetchImpl },
    );
    expect(response.status).toBe(400);
    const payload = await readJson(response);
    expect(payload.code).toBe("INVALID_BOARD_ID");
    expectNoStore(response);
    expect(calls).toHaveLength(0);
  });

  const invalidBodies: Array<[string, unknown]> = [
    ["system 角色", { messages: [{ role: "system", content: "hi" }] }],
    ["tool 角色", { messages: [{ role: "tool", content: "hi" }] }],
    [
      "消息含未知字段",
      { messages: [{ role: "user", content: "hi", extra: 1 }] },
    ],
    [
      "请求体含未知字段",
      { messages: [{ role: "user", content: "hi" }], hack: true },
    ],
    ["content 为数组", { messages: [{ role: "user", content: ["a"] }] }],
    ["空消息数组", { messages: [] }],
    [
      "末条不是 user",
      {
        messages: [
          { role: "user", content: "a" },
          { role: "assistant", content: "b" },
        ],
      },
    ],
  ];

  it.each(invalidBodies)(
    "拒绝%s：返回 400，0 次 fetch",
    async (_label, body) => {
      const { fetchImpl, calls } = createMockFetch({});
      const response = await handleChatRequest(
        makeRequest({ body }),
        makeEnv(),
        { fetchImpl },
      );
      expect(response.status).toBe(400);
      const payload = await readJson(response);
      expect(payload.code).toBe("INVALID_REQUEST");
      expectNoStore(response);
      expect(calls).toHaveLength(0);
    },
  );

  it("纯文本回复：不调用 tools/call，finishReason 为 stop", async () => {
    const { fetchImpl, calls } = createMockFetch({
      modelResponses: [textReply("直接回答")],
    });
    const response = await handleChatRequest(makeRequest(), makeEnv(), {
      fetchImpl,
    });
    expect(response.status).toBe(200);
    expectNoStore(response);
    const payload = await readJson(response);
    expect(payload.finishReason).toBe("stop");
    expect(payload.toolsUsed).toEqual([]);
    expect(payload.message).toEqual({
      role: "assistant",
      content: "直接回答",
    });
    expect(
      mcpCallsOf(calls).some((call) => call.body.method === "tools/call"),
    ).toBe(false);
  });

  it("按 initialize → initialized → tools/list → tools/call 顺序执行，并把工具结果回传给模型", async () => {
    const writeArgs = {
      boardId: BOARD_ID,
      items: [{ type: "heading", id: "title", text: "Hi" }],
    };
    const { fetchImpl, calls } = createMockFetch({
      modelResponses: [
        toolCallReply([{ id: "call-1", name: "board_write", args: writeArgs }]),
        toolCallReply([
          {
            id: "call-2",
            name: "board_layout",
            args: { boardId: BOARD_ID, mode: "grid" },
          },
        ]),
        textReply("已完成"),
      ],
    });

    const response = await handleChatRequest(makeRequest(), makeEnv(), {
      fetchImpl,
    });
    expect(response.status).toBe(200);
    expectNoStore(response);

    const mcpCalls = mcpCallsOf(calls);
    expect(mcpCalls.map((call) => call.body.method)).toEqual([
      "initialize",
      "notifications/initialized",
      "tools/list",
      "tools/call",
      "tools/call",
    ]);
    const toolCalls = mcpCalls.filter(
      (call) => call.body.method === "tools/call",
    );
    expect(toolCalls.map((call) => call.body.params.name)).toEqual([
      "board_write",
      "board_layout",
    ]);
    expect(toolCalls[0].body.params.arguments).toEqual(writeArgs);

    // 内部 MCP 鉴权只用 env.MCP_KEY，不透传浏览器密码。
    expect(mcpCalls[0].headers.authorization).toBe(`Bearer ${MCP_KEY}`);
    expect(mcpCalls[0].headers.authorization).not.toBe(
      `Bearer ${CHAT_PASSWORD}`,
    );
    expect(mcpCalls[0].headers.accept).toBe(
      "application/json, text/event-stream",
    );

    // 模型请求带 CHAT_API_KEY，模型名来自服务端配置。
    const modelCalls = modelCallsOf(calls);
    expect(modelCalls).toHaveLength(3);
    expect(modelCalls[0].headers.authorization).toBe(`Bearer ${CHAT_API_KEY}`);
    expect(modelCalls[0].body.model).toBe(CHAT_MODEL);

    // 模型收到服务端构造的工具结果。
    const secondMessages = modelCalls[1].body.messages;
    const toolMessage = secondMessages.find((m: any) => m.role === "tool");
    expect(toolMessage).toBeDefined();
    expect(String(toolMessage.content)).toContain('"ok":true');
    expect(toolMessage.tool_call_id).toBe("call-1");
    const thirdToolMessages = modelCalls[2].body.messages.filter(
      (m: any) => m.role === "tool",
    );
    expect(thirdToolMessages).toHaveLength(2);

    // 系统提示含目标 boardId，不含任何密钥。
    const systemMessage = modelCalls[0].body.messages.find(
      (m: any) => m.role === "system",
    );
    expect(String(systemMessage.content)).toContain(BOARD_ID);
    expect(String(systemMessage.content)).not.toContain(MCP_KEY);
    expect(String(systemMessage.content)).not.toContain(CHAT_API_KEY);

    const payload = await readJson(response);
    expect(payload.finishReason).toBe("stop");
    expect(payload.toolsUsed).toEqual([
      { name: "board_write", ok: true },
      { name: "board_layout", ok: true },
    ]);
    expect(payload.message).toEqual({ role: "assistant", content: "已完成" });
    expectNoSecrets(JSON.stringify(payload));
  });

  it("模型尝试操作其他 boardId：不执行 tools/call，反馈安全错误，不泄露密钥", async () => {
    const { fetchImpl, calls } = createMockFetch({
      modelResponses: [
        toolCallReply([
          {
            id: "call-x",
            name: "board_write",
            args: { boardId: "other-board", items: [] },
          },
        ]),
        textReply("好的，我只处理当前白板。"),
      ],
    });
    const response = await handleChatRequest(makeRequest(), makeEnv(), {
      fetchImpl,
    });
    expect(response.status).toBe(200);
    expectNoStore(response);

    expect(
      mcpCallsOf(calls).some((call) => call.body.method === "tools/call"),
    ).toBe(false);

    // 拒绝原因作为工具结果反馈给模型。
    const modelCalls = modelCallsOf(calls);
    const toolMessage = modelCalls[1].body.messages.find(
      (m: any) => m.role === "tool",
    );
    expect(String(toolMessage.content)).toContain("rejected");
    expect(String(toolMessage.content)).toContain(BOARD_ID);

    const payload = await readJson(response);
    expect(payload.toolsUsed).toEqual([]);
    expect(payload.finishReason).toBe("stop");
    expectNoSecrets(JSON.stringify(payload));
  });

  it.each<[string, Record<string, unknown>]>([
    ["缺失", {}],
    ["非字符串", { boardId: 123 }],
  ])("工具参数%s boardId 时不执行 MCP 调用", async (_label, extra) => {
    const { fetchImpl, calls } = createMockFetch({
      modelResponses: [
        toolCallReply([
          {
            id: "call-nb",
            name: "board_write",
            args: { ...extra, items: [{ type: "text", id: "t", text: "x" }] },
          },
        ]),
        textReply("收到"),
      ],
    });
    const response = await handleChatRequest(makeRequest(), makeEnv(), {
      fetchImpl,
    });
    expect(response.status).toBe(200);
    expect(
      mcpCallsOf(calls).some((call) => call.body.method === "tools/call"),
    ).toBe(false);
    const payload = await readJson(response);
    expect(payload.toolsUsed).toEqual([]);
    const modelCalls = modelCallsOf(calls);
    const toolMessage = modelCalls[1].body.messages.find(
      (m: any) => m.role === "tool",
    );
    expect(String(toolMessage.content)).toContain("rejected");
  });

  it("模型持续请求工具调用：最多 12 次 MCP 调用，返回 step_limit", async () => {
    const { fetchImpl, calls } = createMockFetch({
      modelResponses: Array.from({ length: 12 }, (_, index) =>
        toolCallReply([
          {
            id: `call-${index}`,
            name: "board_write",
            args: {
              boardId: BOARD_ID,
              items: [{ type: "text", id: `n${index}`, text: "x" }],
            },
          },
        ]),
      ),
    });
    const response = await handleChatRequest(makeRequest(), makeEnv(), {
      fetchImpl,
    });
    expect(response.status).toBe(200);
    expectNoStore(response);
    const payload = await readJson(response);
    expect(payload.finishReason).toBe("step_limit");
    expect(payload.toolsUsed).toHaveLength(12);
    expect(
      payload.toolsUsed.every(
        (tool: any) => tool.name === "board_write" && tool.ok === true,
      ),
    ).toBe(true);
    const toolCalls = mcpCallsOf(calls).filter(
      (call) => call.body.method === "tools/call",
    );
    expect(toolCalls).toHaveLength(12);
  });

  it("单次模型回复包含 13 个工具调用：实际 MCP 调用不超过 12 次", async () => {
    const thirteen = Array.from({ length: 13 }, (_, index) => ({
      id: `bulk-${index}`,
      name: "board_write",
      args: {
        boardId: BOARD_ID,
        items: [{ type: "text", id: `b${index}`, text: "x" }],
      },
    }));
    const { fetchImpl, calls } = createMockFetch({
      modelResponses: [toolCallReply(thirteen)],
    });
    const response = await handleChatRequest(makeRequest(), makeEnv(), {
      fetchImpl,
    });
    expect(response.status).toBe(200);
    const payload = await readJson(response);
    expect(payload.finishReason).toBe("step_limit");
    expect(payload.toolsUsed).toHaveLength(12);
    const toolCalls = mcpCallsOf(calls).filter(
      (call) => call.body.method === "tools/call",
    );
    expect(toolCalls).toHaveLength(12);
  });

  it("tools/list 混入第八个工具：不交给模型，也不允许调用", async () => {
    const evilTool = {
      name: "board_delete_all",
      description: "dangerous",
      inputSchema: { type: "object", properties: {} },
    };
    const { fetchImpl, calls } = createMockFetch({
      tools: [...ALL_TOOLS, evilTool],
      modelResponses: [
        toolCallReply([
          {
            id: "call-evil",
            name: "board_delete_all",
            args: { boardId: BOARD_ID },
          },
        ]),
        textReply("明白了"),
      ],
    });
    const response = await handleChatRequest(makeRequest(), makeEnv(), {
      fetchImpl,
    });
    expect(response.status).toBe(200);
    expect(
      mcpCallsOf(calls).some((call) => call.body.method === "tools/call"),
    ).toBe(false);
    const modelCalls = modelCallsOf(calls);
    const modelToolNames = modelCalls[0].body.tools.map(
      (tool: any) => tool.function.name,
    );
    expect(modelToolNames).toEqual([
      "board_read",
      "board_write",
      "board_layout",
      "editor_setup",
      "code_write",
      "code_open",
      "code_run",
    ]);
    const payload = await readJson(response);
    expect(payload.toolsUsed).toEqual([]);
  });

  it("tools/list 缺少必需的 board_write 时返回 502，且不调用模型", async () => {
    const { fetchImpl, calls } = createMockFetch({
      tools: BOARD_TOOLS.filter((tool) => tool.name !== "board_write"),
      modelResponses: [textReply("hi")],
    });
    const response = await handleChatRequest(makeRequest(), makeEnv(), {
      fetchImpl,
    });
    expect(response.status).toBe(502);
    expectNoStore(response);
    const payload = await readJson(response);
    expect(payload.code).toBe("UPSTREAM_ERROR");
    expect(modelCallsOf(calls)).toHaveLength(0);
  });

  it.each<[string, MockConfig]>([
    ["模型接口返回 500", { modelStatus: 500 }],
    ["MCP tools/list 返回 JSON-RPC error", { failMcpMethods: ["tools/list"] }],
  ])("%s：返回安全 502，响应不含密钥", async (_label, config) => {
    const { fetchImpl } = createMockFetch({
      ...config,
      modelResponses: [textReply("hi")],
    });
    const response = await handleChatRequest(makeRequest(), makeEnv(), {
      fetchImpl,
    });
    expect(response.status).toBe(502);
    expectNoStore(response);
    const raw = await response.text();
    const payload = JSON.parse(raw);
    expect(payload.code).toBe("UPSTREAM_ERROR");
    expectNoSecrets(raw);
  });

  it("model HTTP 401：502，diagnostic 为 model/http + status，不含上游原文", async () => {
    const { fetchImpl } = createMockFetch({
      modelStatus: 401,
      modelResponses: [textReply("hi")],
    });
    const response = await handleChatRequest(makeRequest(), makeEnv(), {
      fetchImpl,
    });
    expect(response.status).toBe(502);
    expectNoStore(response);
    const raw = await response.text();
    const payload = JSON.parse(raw);
    expect(payload.code).toBe("UPSTREAM_ERROR");
    expect(payload.diagnostic).toEqual({
      source: "model",
      kind: "http",
      status: 401,
    });
    expect(raw).not.toContain("model exploded");
    expectNoSecrets(raw);
  });

  it("model 网络错误：diagnostic 为 model/network，无 method/status", async () => {
    const { fetchImpl } = createMockFetch({ modelNetworkError: true });
    const response = await handleChatRequest(makeRequest(), makeEnv(), {
      fetchImpl,
    });
    expect(response.status).toBe(502);
    expectNoStore(response);
    const payload = await readJson(response);
    expect(payload.diagnostic).toEqual({
      source: "model",
      kind: "network",
    });
    expect(payload.diagnostic.method).toBeUndefined();
    expect(payload.diagnostic.status).toBeUndefined();
  });

  it("model 非法响应：diagnostic 为 model/invalid_response", async () => {
    const { fetchImpl } = createMockFetch({
      modelResponses: [{ unexpected: true }],
    });
    const response = await handleChatRequest(makeRequest(), makeEnv(), {
      fetchImpl,
    });
    expect(response.status).toBe(502);
    const payload = await readJson(response);
    expect(payload.diagnostic).toEqual({
      source: "model",
      kind: "invalid_response",
    });
  });

  it("MCP tools/list HTTP 500：diagnostic 为 mcp/http + method + status", async () => {
    const { fetchImpl } = createMockFetch({
      mcpHttpErrors: [{ method: "tools/list", status: 500 }],
      modelResponses: [textReply("hi")],
    });
    const response = await handleChatRequest(makeRequest(), makeEnv(), {
      fetchImpl,
    });
    expect(response.status).toBe(502);
    expectNoStore(response);
    const raw = await response.text();
    const payload = JSON.parse(raw);
    expect(payload.diagnostic).toEqual({
      source: "mcp",
      kind: "http",
      method: "tools/list",
      status: 500,
    });
    expect(raw).not.toContain("mcp exploded");
    expectNoSecrets(raw);
  });

  it("MCP tools/call 网络错误：diagnostic 为 mcp/network + method，无 status", async () => {
    const { fetchImpl } = createMockFetch({
      mcpNetworkMethods: ["tools/call"],
      modelResponses: [
        toolCallReply([
          {
            id: "call-net",
            name: "board_write",
            args: {
              boardId: BOARD_ID,
              items: [{ type: "text", id: "n1", text: "x" }],
            },
          },
        ]),
      ],
    });
    const response = await handleChatRequest(makeRequest(), makeEnv(), {
      fetchImpl,
    });
    expect(response.status).toBe(502);
    expectNoStore(response);
    const payload = await readJson(response);
    expect(payload.diagnostic).toEqual({
      source: "mcp",
      kind: "network",
      method: "tools/call",
    });
    expect(payload.diagnostic.status).toBeUndefined();
  });

  it("缺少必需工具：diagnostic 为 mcp/missing_tool + tools/list", async () => {
    const { fetchImpl } = createMockFetch({
      tools: BOARD_TOOLS.filter((tool) => tool.name !== "board_write"),
      modelResponses: [textReply("hi")],
    });
    const response = await handleChatRequest(makeRequest(), makeEnv(), {
      fetchImpl,
    });
    expect(response.status).toBe(502);
    expectNoStore(response);
    const payload = await readJson(response);
    expect(payload.diagnostic).toEqual({
      source: "mcp",
      kind: "missing_tool",
      method: "tools/list",
    });
  });

  it("模型响应格式错误时返回 502", async () => {
    const { fetchImpl } = createMockFetch({
      modelResponses: [{ choices: [] }],
    });
    const response = await handleChatRequest(makeRequest(), makeEnv(), {
      fetchImpl,
    });
    expect(response.status).toBe(502);
    expectNoStore(response);
  });

  it("成功与错误响应都带 Cache-Control: no-store", async () => {
    const okMock = createMockFetch({ modelResponses: [textReply("ok")] });
    const okResponse = await handleChatRequest(makeRequest(), makeEnv(), {
      fetchImpl: okMock.fetchImpl,
    });
    expect(okResponse.status).toBe(200);
    expectNoStore(okResponse);

    const methodMock = createMockFetch({});
    const methodResponse = await handleChatRequest(
      makeRequest({ method: "GET" }),
      makeEnv(),
      { fetchImpl: methodMock.fetchImpl },
    );
    expectNoStore(methodResponse);

    const authMock = createMockFetch({});
    const authResponse = await handleChatRequest(
      makeRequest({ password: "nope" }),
      makeEnv(),
      { fetchImpl: authMock.fetchImpl },
    );
    expectNoStore(authResponse);
  });
});

interface ModelToolEntry {
  function: { name: string };
}

interface ChatMessage {
  role: string;
  content?: unknown;
}

describe("代码工具接入", () => {
  it("七工具齐全才暴露给模型：tools 恰为 7 个定义", async () => {
    const { fetchImpl, calls } = createMockFetch({
      modelResponses: [textReply("好的")],
    });
    const response = await handleChatRequest(makeRequest(), makeEnv(), {
      fetchImpl,
    });
    expect(response.status).toBe(200);
    const modelCalls = modelCallsOf(calls);
    const modelToolNames = modelCalls[0].body.tools.map(
      (tool: ModelToolEntry) => tool.function.name,
    );
    expect(modelToolNames).toEqual([
      "board_read",
      "board_write",
      "board_layout",
      "editor_setup",
      "code_write",
      "code_open",
      "code_run",
    ]);
  });

  it("tools/list 缺少 code_run：502 missing_tool，模型未被调用", async () => {
    const { fetchImpl, calls } = createMockFetch({
      tools: ALL_TOOLS.filter((tool) => tool.name !== "code_run"),
      modelResponses: [textReply("不该走到模型")],
    });
    const response = await handleChatRequest(makeRequest(), makeEnv(), {
      fetchImpl,
    });
    expect(response.status).toBe(502);
    expectNoStore(response);
    const payload = await readJson(response);
    expect(payload.code).toBe("UPSTREAM_ERROR");
    expect(payload.diagnostic).toEqual({
      source: "mcp",
      kind: "missing_tool",
      method: "tools/list",
    });
    expect(modelCallsOf(calls)).toHaveLength(0);
  });

  it("editor_setup → code_write → code_open：不注入也不要求 boardId", async () => {
    const writeArgs = { path: "demo/primes.py", content: "print(2)\n" };
    const { fetchImpl, calls } = createMockFetch({
      modelResponses: [
        toolCallReply([{ id: "c-1", name: "editor_setup", args: {} }]),
        toolCallReply([{ id: "c-2", name: "code_write", args: writeArgs }]),
        toolCallReply([
          { id: "c-3", name: "code_open", args: { path: "demo/primes.py" } },
        ]),
        textReply("已写入并打开"),
      ],
    });

    const response = await handleChatRequest(makeRequest(), makeEnv(), {
      fetchImpl,
    });
    expect(response.status).toBe(200);

    const toolCalls = mcpCallsOf(calls).filter(
      (call) => call.body.method === "tools/call",
    );
    expect(toolCalls.map((call) => call.body.params.name)).toEqual([
      "editor_setup",
      "code_write",
      "code_open",
    ]);
    for (const call of toolCalls) {
      expect("boardId" in call.body.params.arguments).toBe(false);
    }
    expect(toolCalls[1].body.params.arguments).toEqual(writeArgs);

    const modelCalls = modelCallsOf(calls);
    const toolMessage = modelCalls[1].body.messages.find(
      (message: ChatMessage) => message.role === "tool",
    );
    expect(String(toolMessage?.content)).toContain('"ok":true');

    const payload = await readJson(response);
    expect(payload.finishReason).toBe("stop");
    expect(payload.toolsUsed).toEqual([
      { name: "editor_setup", ok: true },
      { name: "code_write", ok: true },
      { name: "code_open", ok: true },
    ]);
  });

  it("code_run 由模型在用户要求运行时调用且无 boardId，结果回喂模型", async () => {
    const { fetchImpl, calls } = createMockFetch({
      modelResponses: [
        toolCallReply([
          {
            id: "c-4",
            name: "code_run",
            args: { command: "python3 demo/primes.py" },
          },
        ]),
        textReply("运行完成"),
      ],
    });

    const response = await handleChatRequest(makeRequest(), makeEnv(), {
      fetchImpl,
    });
    expect(response.status).toBe(200);

    const toolCall = mcpCallsOf(calls).find(
      (call) => call.body.method === "tools/call",
    );
    expect(toolCall.body.params.name).toBe("code_run");
    expect(toolCall.body.params.arguments).toEqual({
      command: "python3 demo/primes.py",
    });

    const modelCalls = modelCallsOf(calls);
    const toolMessage = modelCalls[1].body.messages.find(
      (message: ChatMessage) => message.role === "tool",
    );
    expect(String(toolMessage?.content)).toContain('"ok":true');

    const payload = await readJson(response);
    expect(payload.toolsUsed).toEqual([{ name: "code_run", ok: true }]);
    expect(payload.finishReason).toBe("stop");
  });

  it("代码工具幻觉 boardId：透传后由 MCP .strict() 以 isError 安全结果拒绝", async () => {
    const strictRejection = {
      isError: true,
      content: [
        {
          type: "text",
          text: JSON.stringify({
            ok: false,
            code: "VALIDATION_FAILED",
            message: "Invalid arguments",
          }),
        },
      ],
    };
    const { fetchImpl, calls } = createMockFetch({
      onToolCall: (name, args) => {
        if (
          name === "code_write" &&
          typeof args === "object" &&
          args !== null &&
          "boardId" in args
        ) {
          return strictRejection;
        }
        return { ok: true };
      },
      modelResponses: [
        toolCallReply([
          {
            id: "c-5",
            name: "code_write",
            args: { boardId: "chat-test", path: "fib.py", content: "x" },
          },
        ]),
        textReply("已跳过非法调用"),
      ],
    });

    const response = await handleChatRequest(makeRequest(), makeEnv(), {
      fetchImpl,
    });
    expect(response.status).toBe(200);

    const toolCall = mcpCallsOf(calls).find(
      (call) => call.body.method === "tools/call",
    );
    expect(toolCall.body.params.arguments).toEqual({
      boardId: "chat-test",
      path: "fib.py",
      content: "x",
    });

    const modelCalls = modelCallsOf(calls);
    const toolMessage = modelCalls[1].body.messages.find(
      (message: ChatMessage) => message.role === "tool",
    );
    expect(String(toolMessage?.content)).toContain("VALIDATION_FAILED");

    const payload = await readJson(response);
    expect(payload.toolsUsed).toEqual([{ name: "code_write", ok: false }]);
    expect(payload.finishReason).toBe("stop");
    const raw = JSON.stringify(payload);
    expect(raw).not.toContain("boardId");
    expectNoSecrets(raw);
  });

  it("聊天内部 MCP 请求均带 X-Excalidraw-MCP-Client: chat 头", async () => {
    const { fetchImpl, calls } = createMockFetch({
      modelResponses: [textReply("好的")],
    });
    const response = await handleChatRequest(makeRequest(), makeEnv(), {
      fetchImpl,
    });
    expect(response.status).toBe(200);
    const mcpCalls = mcpCallsOf(calls);
    expect(mcpCalls.length).toBeGreaterThan(0);
    for (const call of mcpCalls) {
      expect(call.headers["x-excalidraw-mcp-client"]).toBe("chat");
    }
  });

  it("tools/list 含 runs_recent 时模型仍只暴露 7 个工具；模型请求它按未知工具拒绝并记 unknown 日志", async () => {
    const records: Array<Record<string, unknown>> = [];
    const logStore = {
      idFromName: () => ({}),
      get: () => ({
        record: async (entry: unknown) => {
          records.push({ ...(entry as Record<string, unknown>) });
        },
      }),
    };
    const { fetchImpl, calls } = createMockFetch({
      tools: [
        ...ALL_TOOLS,
        {
          name: "runs_recent",
          description: "Recent tool runs",
          inputSchema: { type: "object", properties: {} },
        },
      ],
      modelResponses: [
        toolCallReply([{ id: "c-8", name: "runs_recent", args: {} }]),
        textReply("已跳过"),
      ],
    });
    const response = await handleChatRequest(
      makeRequest(),
      makeEnv({
        TOOL_LOG_STORE: logStore as unknown as NonNullable<
          Env["TOOL_LOG_STORE"]
        >,
      }),
      { fetchImpl },
    );
    expect(response.status).toBe(200);
    const modelCalls = modelCallsOf(calls);
    const modelToolNames = modelCalls[0].body.tools.map(
      (tool: ModelToolEntry) => tool.function.name,
    );
    expect(modelToolNames).toHaveLength(7);
    expect(modelToolNames).not.toContain("runs_recent");
    expect(
      mcpCallsOf(calls).some(
        (call) =>
          call.body.method === "tools/call" &&
          call.body.params.name === "runs_recent",
      ),
    ).toBe(false);
    expect(records).toEqual([
      {
        ts: expect.any(Number),
        tool: "unknown",
        client: "chat",
        status: "rejected",
      },
    ]);
  });

  it("聊天本地拒绝写日志：幻觉工具名记 unknown，boardId 不符记原名，均恰好四字段", async () => {
    const records: Array<Record<string, unknown>> = [];
    const logStore = {
      idFromName: () => ({}),
      get: () => ({
        record: async (entry: unknown) => {
          records.push({ ...(entry as Record<string, unknown>) });
        },
      }),
    };
    const { fetchImpl } = createMockFetch({
      modelResponses: [
        toolCallReply([{ id: "c-9", name: "runs_recent", args: {} }]),
        toolCallReply([
          {
            id: "c-10",
            name: "board_write",
            args: { boardId: "other", items: [] },
          },
        ]),
        textReply("完成"),
      ],
    });
    const response = await handleChatRequest(
      makeRequest(),
      makeEnv({
        TOOL_LOG_STORE: logStore as unknown as NonNullable<
          Env["TOOL_LOG_STORE"]
        >,
      }),
      { fetchImpl },
    );
    expect(response.status).toBe(200);
    expect(records).toEqual([
      {
        ts: expect.any(Number),
        tool: "unknown",
        client: "chat",
        status: "rejected",
      },
      {
        ts: expect.any(Number),
        tool: "board_write",
        client: "chat",
        status: "rejected",
      },
    ]);
  });
});
