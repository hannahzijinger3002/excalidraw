import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";

import {
  MCP_CLIENT_HEADER,
  normalizeMcpClient,
  withToolHooks,
} from "./tool-hooks";
import {
  getToolLogStore,
  queryRunsRecent,
  runsRecentInputSchema,
} from "./tool-log";
import {
  boardIdSchema,
  boardLayoutInputSchema,
  boardWriteInputSchema,
} from "./board-types";
import { registerCodeTools } from "./code-tools";

import type { ToolHooksContext } from "./tool-hooks";
import type { ToolLogStore } from "./tool-log";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

import type { BoardStore } from "./board-store";

export interface McpEnv {
  BOARD_STORE: DurableObjectNamespace<BoardStore>;
  TOOL_LOG_STORE?: DurableObjectNamespace<ToolLogStore>;
  OPENLABS_TOKEN?: string;
  OPENLABS_API_URL?: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const toToolResult = (result: unknown): CallToolResult => ({
  ...(isRecord(result) && result.ok === true ? {} : { isError: true }),
  content: [
    {
      type: "text",
      text: JSON.stringify(result),
    },
  ],
  structuredContent: isRecord(result) ? { ...result } : { value: result },
});

const runBoardOperation = async (
  operation: () => Promise<unknown>,
): Promise<CallToolResult> => {
  try {
    return toToolResult(await operation());
  } catch {
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: JSON.stringify({
            ok: false,
            code: "INTERNAL_ERROR",
            message: "Board operation failed",
          }),
        },
      ],
      structuredContent: {
        ok: false,
        code: "INTERNAL_ERROR",
        message: "Board operation failed",
      },
    };
  }
};

const getBoardStore = (
  namespace: DurableObjectNamespace<BoardStore>,
  boardId: string,
): DurableObjectStub<BoardStore> =>
  namespace.get(namespace.idFromName(boardId));

const registerBoardTools = (
  server: McpServer,
  namespace: DurableObjectNamespace<BoardStore>,
  hooks: ToolHooksContext,
): void => {
  const { client, writer } = hooks;
  server.registerTool(
    "board_read",
    {
      title: "Read board",
      description:
        "Read a whiteboard snapshot using an explicit boardId " +
        "(1-64 letters, digits, _ or -). Returns " +
        "{ ok: true, board: { boardId, version, layoutMode, items } } " +
        "on success, or { ok: false, code, message } on failure. " +
        "No default boardId is applied.",
      inputSchema: z.object({ boardId: boardIdSchema }),
      annotations: {
        readOnlyHint: true,
        openWorldHint: false,
      },
    },
    async ({ boardId }) =>
      runBoardOperation(() =>
        withToolHooks({
          name: "board_read",
          client,
          writer,
          handler: () => getBoardStore(namespace, boardId).read(boardId),
        }),
      ),
  );

  server.registerTool(
    "board_write",
    {
      title: "Upsert board items",
      description:
        "Upsert typed items on a whiteboard by item id " +
        "(insert new ids, update existing ids in place while preserving their order). " +
        "This is an upsert ONLY: it never replaces the whole board, " +
        "never deletes omitted items, and never clears the board. " +
        "Supported types: heading, text, list, note, box, code, arrow. " +
        "Arrow from/to must reference non-arrow item ids that already exist " +
        "on the board or appear in the same batch.",
      inputSchema: boardWriteInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ boardId, items }) =>
      runBoardOperation(() =>
        withToolHooks({
          name: "board_write",
          client,
          writer,
          handler: () =>
            getBoardStore(namespace, boardId).write(boardId, items),
        }),
      ),
  );

  server.registerTool(
    "board_layout",
    {
      title: "Lay out board",
      description:
        "Compute a deterministic non-overlapping layout for a whiteboard " +
        "using mode 'document' (single-column flow), 'grid' (2-4 column grid), " +
        "or 'flow' (directed layered graph from arrow from -> to). " +
        "When mode is omitted, returns the layout computed with the board's " +
        "current layoutMode without changing it.",
      inputSchema: boardLayoutInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ boardId, mode }) =>
      runBoardOperation(() =>
        withToolHooks({
          name: "board_layout",
          client,
          writer,
          handler: () => {
            const store = getBoardStore(namespace, boardId);
            return mode === undefined
              ? store.read(boardId)
              : store.layout(boardId, mode);
          },
        }),
      ),
  );
};

const registerRunsRecentTool = (
  server: McpServer,
  env: McpEnv,
  hooks: ToolHooksContext,
): void => {
  const { client, writer } = hooks;
  server.registerTool(
    "runs_recent",
    {
      title: "Recent tool runs",
      description:
        "Return recent MCP tool invocation metadata (ts, tool, client, " +
        "status, truncated) for daily report statistics. Metadata only: " +
        "no arguments, file content, commands, outputs, or URLs.",
      inputSchema: runsRecentInputSchema,
      annotations: {
        readOnlyHint: true,
        openWorldHint: false,
      },
    },
    async (args) =>
      toToolResult(
        await withToolHooks({
          name: "runs_recent",
          client,
          writer,
          handler: () =>
            env.TOOL_LOG_STORE
              ? queryRunsRecent(env.TOOL_LOG_STORE, args)
              : Promise.resolve({
                  ok: false as const,
                  code: "INTERNAL_ERROR" as const,
                  message: "Tool log is not configured",
                }),
        }),
      ),
  );
};

export const handleMcpPost = async (
  request: Request,
  env: McpEnv,
): Promise<Response> => {
  const client = normalizeMcpClient(request.headers.get(MCP_CLIENT_HEADER));
  const logNamespace = env.TOOL_LOG_STORE;
  const hooks: ToolHooksContext = {
    client,
    ...(logNamespace
      ? {
          writer: {
            record: (entry) => getToolLogStore(logNamespace).record(entry),
          },
        }
      : {}),
  };

  const server = new McpServer({
    name: "excalidraw-board",
    version: "1.0.0",
  });
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });

  registerBoardTools(server, env.BOARD_STORE, hooks);
  registerCodeTools(server, env, toToolResult, hooks);
  registerRunsRecentTool(server, env, hooks);

  let connected = false;
  try {
    await server.connect(transport);
    connected = true;

    const response = await transport.handleRequest(request);
    const headers = new Headers(response.headers);
    headers.set("Cache-Control", "no-store");
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  } finally {
    if (connected) {
      // McpServer.close() delegates to Protocol.close(), which already closes
      // the connected transport. Do not call transport.close() a second time.
      await server.close();
    } else {
      await transport.close();
    }
  }
};
