import { LATEST_PROTOCOL_VERSION } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

import { verifyBearerAuth } from "./auth";
import { parseBoardId } from "./board-types";

export interface ChatEnv {
  CHAT_PASSWORD?: string;
  CHAT_API_URL?: string;
  CHAT_API_KEY?: string;
  CHAT_MODEL?: string;
  MCP_KEY?: string;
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

const ALLOWED_TOOL_NAMES = [
  "board_read",
  "board_write",
  "board_layout",
] as const;

class ChatError extends Error {
  constructor(
    readonly status: number,
    readonly code: ChatErrorCode,
    message: string,
  ) {
    super(message);
  }
}

class UpstreamError extends Error {}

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

const MCP_LOG_METHODS = new Set([
  "initialize",
  "notifications/initialized",
  "tools/list",
  "tools/call",
]);

const mcpLogMethod = (payload: unknown): string =>
  isRecord(payload) &&
  typeof payload.method === "string" &&
  MCP_LOG_METHODS.has(payload.method)
    ? payload.method
    : "unknown";

const createMcpClient = (
  mcpUrl: string,
  mcpKey: string,
  fetchImpl: FetchImpl,
) => {
  let nextId = 0;

  const rpcHeaders = (): Record<string, string> => ({
    Authorization: `Bearer ${mcpKey}`,
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
  });

  const post = async (
    payload: unknown,
    expectResult: boolean,
  ): Promise<unknown> => {
    const method = mcpLogMethod(payload);
    let response: Response;
    try {
      response = await fetchImpl(mcpUrl, {
        method: "POST",
        headers: rpcHeaders(),
        body: JSON.stringify(payload),
      });
    } catch {
      console.error("Chat MCP network error", { method });
      throw new UpstreamError("board service unreachable");
    }

    const text = await response.text().catch(() => "");
    if (!response.ok) {
      console.error("Chat MCP HTTP error", {
        method,
        status: response.status,
      });
      throw new UpstreamError("board service request failed");
    }
    if (text.trim().length === 0) {
      if (!expectResult) {
        return null;
      }
      throw new UpstreamError("board service returned an empty response");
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
        throw new UpstreamError("board service returned an invalid response");
      }
      try {
        parsed = JSON.parse(dataLine.slice("data:".length).trim());
      } catch {
        throw new UpstreamError("board service returned an invalid response");
      }
    }

    if (!isRecord(parsed)) {
      throw new UpstreamError("board service returned an invalid response");
    }
    if (parsed.error != null) {
      throw new UpstreamError("board service reported a failure");
    }
    if (expectResult && !("result" in parsed)) {
      throw new UpstreamError("board service returned an invalid response");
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
        throw new UpstreamError("board service returned an invalid response");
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
        throw new UpstreamError("board service returned an invalid response");
      }
      return result.tools.map((tool) => {
        if (!isRecord(tool) || typeof tool.name !== "string") {
          throw new UpstreamError("board service returned an invalid response");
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
        throw new UpstreamError("board service returned an invalid response");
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
  return new UpstreamError("model API returned an invalid response");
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
    throw new UpstreamError("model API unreachable");
  }
  if (!response.ok) {
    console.error("Chat model HTTP error", { status: response.status });
    throw new UpstreamError("model API request failed");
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
        throw new UpstreamError("board service is missing a required tool");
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
      return errorResponse(
        new ChatError(502, "UPSTREAM_ERROR", "Upstream service error"),
      );
    }
    console.error("Unexpected error in chat request");
    return errorResponse(
      new ChatError(500, "INTERNAL_ERROR", "Internal server error"),
    );
  }
};
