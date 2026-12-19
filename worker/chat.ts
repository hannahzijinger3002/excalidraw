import { LATEST_PROTOCOL_VERSION } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

import { verifyBearerAuth } from "./auth";
import { parseBoardId } from "./board-types";
import { MCP_CLIENT_HEADER } from "./tool-hooks";
import { getToolLogStore } from "./tool-log";

import type { ToolLogStore } from "./tool-log";

export interface ChatEnv {
  CHAT_PASSWORD?: string;
  CHAT_API_URL?: string;
  CHAT_API_KEY?: string;
  CHAT_MODEL?: string;
  MCP_KEY?: string;
  TOOL_LOG_STORE?: DurableObjectNamespace<ToolLogStore>;
}

type FetchImpl = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export interface ChatHandlerOptions {
  fetchImpl?: FetchImpl;
}

type ChatErrorCode =
  | "CHAT_NOT_CONFIGURED"
  | "UNAUTHORIZED"
  | "INVALID_BOARD_ID"
  | "METHOD_NOT_ALLOWED"
  | "INVALID_REQUEST"
  | "UPSTREAM_ERROR"
  | "INTERNAL_ERROR";

const MAX_MESSAGES = 20;
const MAX_MESSAGE_CHARS = 4000;
const MAX_TOTAL_CHARS = 12000;
const MAX_BODY_CHARS = 200_000;
const MAX_TOOL_CALLS = 12;
const MAX_MODEL_STEPS = 12;

const BOARD_TOOL_NAMES = ["board_read", "board_write", "board_layout"] as const;
const CODE_TOOL_NAMES = [
  "editor_setup",
  "code_write",
  "code_open",
  "code_run",
] as const;
const ALLOWED_TOOL_NAMES = [...BOARD_TOOL_NAMES, ...CODE_TOOL_NAMES];
const BOARD_TOOL_NAME_SET = new Set<string>(BOARD_TOOL_NAMES);
const CODE_TOOL_NAME_SET = new Set<string>(CODE_TOOL_NAMES);

class ChatError extends Error {
  constructor(
    readonly status: number,
    readonly code: ChatErrorCode,
    message: string,
  ) {
    super(message);
  }
}

type ChatDiagnostic =
  | { source: "model"; kind: "network" | "invalid_response" }
  | { source: "model"; kind: "http"; status: number }
  | {
      source: "mcp";
      kind: "network" | "invalid_response";
      method: McpRpcMethod;
    }
  | { source: "mcp"; kind: "http"; method: McpRpcMethod; status: number }
  | { source: "mcp"; kind: "missing_tool"; method: "tools/list" };

class UpstreamError extends Error {
  constructor(message: string, readonly diagnostic: ChatDiagnostic) {
    super(message);
    this.name = "UpstreamError";
  }
}

const jsonResponse = (
  body: unknown,
  status = 200,
  headers?: Record<string, string>,
) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...headers,
    },
  });

const errorResponse = (error: ChatError): Response =>
  jsonResponse(
    {
      error: error.message,
      code: error.code,
      retryable: error.status >= 500,
    },
    error.status,
    {
      ...(error.status === 405 ? { Allow: "POST" } : {}),
      ...(error.status === 401 ? { "WWW-Authenticate": "Bearer" } : {}),
    },
  );

const formatZodError = (error: z.ZodError): string => {
  const issue = error.issues[0];
  if (!issue) {
    return "Invalid input";
  }
  const path = issue.path.map((part) => String(part)).join(".");
  return path ? `${path}: ${issue.message}` : issue.message;
};

const chatMessageSchema = z.strictObject({
  role: z.enum(["user", "assistant"]),
  content: z
    .string()
    .min(1, "content must not be empty")
    .max(MAX_MESSAGE_CHARS, "content exceeds the 4000 character limit"),
});

const chatRequestSchema = z
  .strictObject({
    messages: z
      .array(chatMessageSchema)
      .min(1, "messages must not be empty")
      .max(MAX_MESSAGES, "too many messages"),
  })
  .superRefine((body, ctx) => {
    const last = body.messages[body.messages.length - 1];
    if (last && last.role !== "user") {
      ctx.addIssue({
        code: "custom",
        message: 'last message must have role "user"',
      });
    }
    const totalChars = body.messages.reduce(
      (sum, message) => sum + message.content.length,
      0,
    );
    if (totalChars > MAX_TOTAL_CHARS) {
      ctx.addIssue({
        code: "custom",
        message: "combined message text exceeds the 12000 character limit",
      });
    }
  });

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

interface McpToolDefinition {
  name: string;
  description?: string;
  inputSchema?: unknown;
}

const MCP_METHODS = [
  "initialize",
  "notifications/initialized",
  "tools/list",
  "tools/call",
] as const;

type McpRpcMethod = typeof MCP_METHODS[number];

const mcpRpcMethod = (payload: unknown): McpRpcMethod | undefined => {
  if (!isRecord(payload) || typeof payload.method !== "string") {
    return undefined;
  }
  switch (payload.method) {
    case "initialize":
    case "notifications/initialized":
    case "tools/list":
    case "tools/call":
      return payload.method;
    default:
      return undefined;
  }
};

const mcpLogMethod = (payload: unknown): McpRpcMethod | "unknown" =>
  mcpRpcMethod(payload) ?? "unknown";

const mcpInvalidResponse = (method: McpRpcMethod): UpstreamError =>
  new UpstreamError("board service returned an invalid response", {
    source: "mcp",
    kind: "invalid_response",
    method,
  });

const createMcpClient = (
  mcpUrl: string,
  mcpKey: string,
  fetchImpl: FetchImpl,
) => {
  let nextId = 0;

  const rpcHeaders = (): Record<string, string> => ({
    Authorization: `Bearer ${mcpKey}`,
    [MCP_CLIENT_HEADER]: "chat",
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
  });

  const post = async (
    payload: unknown,
    expectResult: boolean,
  ): Promise<unknown> => {
    const logMethod = mcpLogMethod(payload);
    const method = mcpRpcMethod(payload);
    if (method === undefined) {
      // 内部方法无法确认：走通用内部错误，不生成缺少 method 的 MCP diagnostic。
      throw new Error("unrecognized internal MCP method");
    }
    let response: Response;
    try {
      response = await fetchImpl(mcpUrl, {
        method: "POST",
        headers: rpcHeaders(),
        body: JSON.stringify(payload),
      });
    } catch {
      console.error("Chat MCP network error", { method: logMethod });
      throw new UpstreamError("board service unreachable", {
        source: "mcp",
        kind: "network",
        method,
      });
    }

    const text = await response.text().catch(() => "");
    if (!response.ok) {
      console.error("Chat MCP HTTP error", {
        method: logMethod,
        status: response.status,
      });
      throw new UpstreamError("board service request failed", {
        source: "mcp",
        kind: "http",
        status: response.status,
        method,
      });
    }
    if (text.trim().length === 0) {
      if (!expectResult) {
        return null;
      }
      throw mcpInvalidResponse(method);
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      const dataLine = text
        .split("\n")
        .map((line) => line.trim())
        .find((line) => line.startsWith("data:"));
      if (!dataLine) {
        throw mcpInvalidResponse(method);
      }
      try {
        parsed = JSON.parse(dataLine.slice("data:".length).trim());
      } catch {
        throw mcpInvalidResponse(method);
      }
    }

    if (!isRecord(parsed)) {
      throw mcpInvalidResponse(method);
    }
    if (parsed.error != null) {
      throw new UpstreamError("board service reported a failure", {
        source: "mcp",
        kind: "invalid_response",
        method,
      });
    }
    if (expectResult && !("result" in parsed)) {
      throw mcpInvalidResponse(method);
    }
    return parsed.result;
  };

  return {
    initialize: async (): Promise<void> => {
      const result = await post(
        {
          jsonrpc: "2.0",
          id: ++nextId,
          method: "initialize",
          params: {
            protocolVersion: LATEST_PROTOCOL_VERSION,
            capabilities: {},
            clientInfo: { name: "excalidraw-board-chat", version: "1.0.0" },
          },
        },
        true,
      );
      if (!isRecord(result) || typeof result.protocolVersion !== "string") {
        throw mcpInvalidResponse("initialize");
      }
    },

    notifyInitialized: async (): Promise<void> => {
      await post(
        { jsonrpc: "2.0", method: "notifications/initialized" },
        false,
      );
    },

    listTools: async (): Promise<McpToolDefinition[]> => {
      const result = await post(
        { jsonrpc: "2.0", id: ++nextId, method: "tools/list", params: {} },
        true,
      );
      if (!isRecord(result) || !Array.isArray(result.tools)) {
        throw mcpInvalidResponse("tools/list");
      }
      return result.tools.map((tool) => {
        if (!isRecord(tool) || typeof tool.name !== "string") {
          throw mcpInvalidResponse("tools/list");
        }
        return {
          name: tool.name,
          description:
            typeof tool.description === "string" ? tool.description : undefined,
          inputSchema: tool.inputSchema,
        };
      });
    },

    callTool: async (name: string, args: unknown): Promise<unknown> => {
      const result = await post(
        {
          jsonrpc: "2.0",
          id: ++nextId,
          method: "tools/call",
          params: { name, arguments: args },
        },
        true,
      );
      if (!isRecord(result)) {
        throw mcpInvalidResponse("tools/call");
      }
      return result;
    },
  };
};

const toolResultToText = (result: unknown): string => {
  if (isRecord(result) && Array.isArray(result.content)) {
    const parts = result.content.map((part) =>
      isRecord(part) && typeof part.text === "string" ? part.text : "",
    );
    const joined = parts.filter((part) => part.length > 0).join("\n");
    if (joined.length > 0) {
      return joined;
    }
  }
  return JSON.stringify(result) ?? "null";
};

const toolResultOk = (result: unknown): boolean =>
  !(isRecord(result) && result.isError === true);

// 聊天侧本地拒绝只在聊天内部可见：直接写调用日志。
// 幻觉工具名归一为 unknown，绝不把模型字符串原样写入。
const recordChatToolRejection = async (
  env: ChatEnv,
  name: string,
): Promise<void> => {
  const namespace = env.TOOL_LOG_STORE;
  if (!namespace) {
    return;
  }
  const known = BOARD_TOOL_NAME_SET.has(name) || CODE_TOOL_NAME_SET.has(name);
  try {
    await getToolLogStore(namespace).record({
      ts: Date.now(),
      tool: known ? name : "unknown",
      client: "chat",
      status: "rejected",
    });
  } catch {
    console.warn("Chat tool rejection log write failed");
  }
};

interface ModelToolCall {
  id: string;
  function: { name: string; arguments: string };
}

interface ModelReply {
  content: string | null;
  toolCalls: ModelToolCall[];
}

const invalidModelResponse = (): UpstreamError => {
  console.error("Chat model invalid response");
  return new UpstreamError("model API returned an invalid response", {
    source: "model",
    kind: "invalid_response",
  });
};

const callModel = async (options: {
  apiUrl: string;
  apiKey: string;
  model: string;
  messages: unknown[];
  tools: unknown[];
  fetchImpl: FetchImpl;
}): Promise<ModelReply> => {
  const { apiUrl, apiKey, model, messages, tools, fetchImpl } = options;

  let response: Response;
  try {
    response = await fetchImpl(apiUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ model, messages, tools, tool_choice: "auto" }),
    });
  } catch {
    console.error("Chat model network error");
    throw new UpstreamError("model API unreachable", {
      source: "model",
      kind: "network",
    });
  }
  if (!response.ok) {
    console.error("Chat model HTTP error", { status: response.status });
    throw new UpstreamError("model API request failed", {
      source: "model",
      kind: "http",
      status: response.status,
    });
  }

  let parsed: unknown;
  try {
    parsed = await response.json();
  } catch {
    throw invalidModelResponse();
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.choices)) {
    throw invalidModelResponse();
  }
  const choice = parsed.choices[0];
  if (!isRecord(choice) || !isRecord(choice.message)) {
    throw invalidModelResponse();
  }
  const message = choice.message;

  let content: string | null = null;
  if (typeof message.content === "string") {
    content = message.content;
  } else if (message.content !== null && message.content !== undefined) {
    throw invalidModelResponse();
  }

  const toolCalls: ModelToolCall[] = [];
  const rawToolCalls = message.tool_calls;
  if (rawToolCalls !== undefined && rawToolCalls !== null) {
    if (!Array.isArray(rawToolCalls)) {
      throw invalidModelResponse();
    }
    for (const raw of rawToolCalls) {
      if (!isRecord(raw) || typeof raw.id !== "string" || raw.id.length === 0) {
        throw invalidModelResponse();
      }
      const fn = raw.function;
      if (
        !isRecord(fn) ||
        typeof fn.name !== "string" ||
        typeof fn.arguments !== "string"
      ) {
        throw invalidModelResponse();
      }
      toolCalls.push({
        id: raw.id,
        function: { name: fn.name, arguments: fn.arguments },
      });
    }
  }

  return { content, toolCalls };
};

const buildSystemPrompt = (boardId: string): string =>
  [
    "你通过 MCP 白板服务协助用户编辑一块白板。",
    "",
    `当前允许操作的目标白板 boardId 是 "${boardId}"。` +
      "所有工具调用都必须使用这个 boardId，不得操作其他白板。",
    "",
    "你只能使用 MCP 服务返回的白板工具" +
      "（board_read、board_write、board_layout），不要调用不存在的工具。",
    "",
    "根据用户要求，用合适的条目类型创建或修改内容：" +
      "heading、text、list、note、box、code、arrow。" +
      "条目 ID 必须稳定、有意义且不重复。" +
      "新增或修改内容后，调用 board_layout 完成排版。" +
      "不要尝试清空白板。",
    "",
    "当用户要求介绍系统组成部件、结构或工作流程时，" +
      "不要只创建标题和方框：应创建一个 heading 作为标题、" +
      "一个独立的 text 条目作为简要说明、为每个部件创建对应的 box 条目，" +
      "并创建有实际语义的 arrow 条目，表示部件之间的协作、依赖或反馈关系。" +
      "例如“把 agent 的三个部件写到白板上并排好版”这类请求，" +
      "必须包含一个 heading、一个独立 text、三个 box 和至少两条有语义的 arrow。" +
      "arrow 的 from 和 to 必须引用实际存在的部件条目 ID，" +
      "不得引用或指向不存在的条目；不要为凑数量添加无关内容，" +
      "也不要创建没有语义的装饰箭头。写入后仍调用 board_layout 完成排版。",
    "",
    "你还可以使用四个云端编辑器工具：editor_setup、code_write、code_open、code_run。" +
      "代码工具只在 ~/project 中操作用户要求的项目文件，只运行用户明确要求的项目命令；" +
      "不得读取环境变量、凭据或 Secret，不得停止或删除沙箱。" +
      "写文件时按 editor_setup → code_write → code_open 的顺序操作；" +
      "仅当用户要求运行代码时才调用 code_run，若本次对话尚未成功执行 editor_setup，" +
      "运行代码前也应先调用它。任一步骤失败时不得盲目继续后续写文件、打开或运行步骤，" +
      "应根据工具返回的安全错误结果调整或停止。" +
      "代码工具不需要也不接受 boardId，不得把 boardId 传给代码工具；" +
      "不要请求 VS Code 预览 URL。",
  ].join("\n");

export const handleChatRequest = async (
  request: Request,
  env: ChatEnv,
  options: ChatHandlerOptions = {},
): Promise<Response> => {
  const fetchImpl: FetchImpl =
    options.fetchImpl ?? ((input, init) => fetch(input, init));

  try {
    if (request.method !== "POST") {
      throw new ChatError(405, "METHOD_NOT_ALLOWED", "Method not allowed");
    }

    const auth = await verifyBearerAuth(
      request.headers.get("Authorization"),
      env.CHAT_PASSWORD,
    );
    if (!auth.ok) {
      if (auth.reason === "NOT_CONFIGURED") {
        throw new ChatError(
          503,
          "CHAT_NOT_CONFIGURED",
          "Chat is not configured",
        );
      }
      throw new ChatError(401, "UNAUTHORIZED", "Unauthorized");
    }

    if (
      typeof env.CHAT_API_URL !== "string" ||
      env.CHAT_API_URL.length === 0 ||
      typeof env.CHAT_API_KEY !== "string" ||
      env.CHAT_API_KEY.length === 0 ||
      typeof env.CHAT_MODEL !== "string" ||
      env.CHAT_MODEL.length === 0 ||
      typeof env.MCP_KEY !== "string" ||
      env.MCP_KEY.length === 0
    ) {
      throw new ChatError(503, "CHAT_NOT_CONFIGURED", "Chat is not configured");
    }
    const apiUrl = env.CHAT_API_URL;
    const apiKey = env.CHAT_API_KEY;
    const modelName = env.CHAT_MODEL;
    const mcpKey = env.MCP_KEY;

    const url = new URL(request.url);
    const rawBoardId = url.searchParams.get("boardId");
    if (rawBoardId === null) {
      throw new ChatError(
        400,
        "INVALID_BOARD_ID",
        "boardId query parameter is required",
      );
    }
    const boardId = parseBoardId(rawBoardId);
    if (!boardId.ok) {
      throw new ChatError(400, "INVALID_BOARD_ID", boardId.message);
    }

    const contentLength = Number(request.headers.get("Content-Length") ?? "0");
    if (Number.isFinite(contentLength) && contentLength > MAX_BODY_CHARS) {
      throw new ChatError(413, "INVALID_REQUEST", "Request body too large");
    }
    let rawBody: string;
    try {
      rawBody = await request.text();
    } catch {
      throw new ChatError(400, "INVALID_REQUEST", "Invalid request body");
    }
    if (rawBody.length > MAX_BODY_CHARS) {
      throw new ChatError(413, "INVALID_REQUEST", "Request body too large");
    }
    let parsedBody: unknown;
    try {
      parsedBody = JSON.parse(rawBody);
    } catch {
      throw new ChatError(
        400,
        "INVALID_REQUEST",
        "Request body must be valid JSON",
      );
    }
    const bodyResult = chatRequestSchema.safeParse(parsedBody);
    if (!bodyResult.success) {
      throw new ChatError(
        400,
        "INVALID_REQUEST",
        formatZodError(bodyResult.error),
      );
    }

    const mcpUrl = new URL("/api/mcp", url.origin).toString();
    const mcp = createMcpClient(mcpUrl, mcpKey, fetchImpl);

    await mcp.initialize();
    await mcp.notifyInitialized();
    const listedTools = await mcp.listTools();
    const listedToolByName = new Map(
      listedTools.map((tool) => [tool.name, tool] as const),
    );
    const toolDefinitions = ALLOWED_TOOL_NAMES.map((name) => {
      const tool = listedToolByName.get(name);
      if (!tool) {
        throw new UpstreamError("board service is missing a required tool", {
          source: "mcp",
          kind: "missing_tool",
          method: "tools/list",
        });
      }
      return tool;
    });
    const knownToolNames = new Set<string>(ALLOWED_TOOL_NAMES);

    const conversation: unknown[] = [
      { role: "system", content: buildSystemPrompt(boardId.value) },
      ...bodyResult.data.messages.map((message) => ({
        role: message.role,
        content: message.content,
      })),
    ];
    const modelTools = toolDefinitions.map((tool) => ({
      type: "function",
      function: {
        name: tool.name,
        description: tool.description ?? "",
        parameters: isRecord(tool.inputSchema)
          ? tool.inputSchema
          : { type: "object", properties: {} },
      },
    }));

    const toolsUsed: { name: string; ok: boolean }[] = [];
    let executedToolCalls = 0;
    let modelSteps = 0;

    const respond = (
      content: string,
      finishReason: "stop" | "step_limit",
    ): Response =>
      jsonResponse({
        message: { role: "assistant", content },
        toolsUsed,
        finishReason,
      });

    while (true) {
      if (
        executedToolCalls >= MAX_TOOL_CALLS ||
        modelSteps >= MAX_MODEL_STEPS
      ) {
        return respond(
          "工具调用次数已达上限，请缩小需求范围后重试。",
          "step_limit",
        );
      }
      modelSteps += 1;

      const reply = await callModel({
        apiUrl,
        apiKey,
        model: modelName,
        messages: conversation,
        tools: modelTools,
        fetchImpl,
      });

      if (reply.toolCalls.length === 0) {
        return respond(reply.content ?? "", "stop");
      }

      conversation.push({
        role: "assistant",
        content: reply.content,
        tool_calls: reply.toolCalls.map((toolCall) => ({
          id: toolCall.id,
          type: "function",
          function: {
            name: toolCall.function.name,
            arguments: toolCall.function.arguments,
          },
        })),
      });

      for (const toolCall of reply.toolCalls) {
        if (executedToolCalls >= MAX_TOOL_CALLS) {
          return respond(
            "工具调用次数已达上限，请缩小需求范围后重试。",
            "step_limit",
          );
        }

        const name = toolCall.function.name;
        let args: unknown;
        let rejected: string | null = null;
        if (!knownToolNames.has(name)) {
          rejected = `unknown tool "${name}"`;
        } else {
          try {
            args = JSON.parse(toolCall.function.arguments);
          } catch {
            rejected = "function.arguments must be valid JSON";
          }
          if (rejected === null && !isRecord(args)) {
            rejected = "function.arguments must be a JSON object";
          }
          if (
            rejected === null &&
            BOARD_TOOL_NAME_SET.has(name) &&
            !(
              isRecord(args) &&
              "boardId" in args &&
              typeof args.boardId === "string" &&
              args.boardId === boardId.value
            )
          ) {
            rejected = `boardId must be "${boardId.value}"`;
          }
        }

        if (rejected !== null) {
          await recordChatToolRejection(env, name);
          conversation.push({
            role: "tool",
            tool_call_id: toolCall.id,
            content: JSON.stringify({
              ok: false,
              message: `Tool call rejected: ${rejected}.`,
            }),
          });
          continue;
        }

        const result = await mcp.callTool(name, args);
        executedToolCalls += 1;
        toolsUsed.push({ name, ok: toolResultOk(result) });
        conversation.push({
          role: "tool",
          tool_call_id: toolCall.id,
          content: toolResultToText(result),
        });
      }
    }
  } catch (error) {
    if (error instanceof ChatError) {
      return errorResponse(error);
    }
    if (error instanceof UpstreamError) {
      console.error("Chat upstream error", { message: error.message });
      return jsonResponse(
        {
          error: "Upstream service error",
          code: "UPSTREAM_ERROR",
          retryable: true,
          diagnostic: error.diagnostic,
        },
        502,
      );
    }
    console.error("Unexpected error in chat request");
    return errorResponse(
      new ChatError(500, "INTERNAL_ERROR", "Internal server error"),
    );
  }
};
