import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";

import {
  boardIdSchema,
  boardLayoutInputSchema,
  boardWriteInputSchema,
} from "./board-types";
import { registerCodeTools } from "./code-tools";

import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

import type { BoardStore } from "./board-store";

export interface McpEnv {
  BOARD_STORE: DurableObjectNamespace<BoardStore>;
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
): void => {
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
      runBoardOperation(() => getBoardStore(namespace, boardId).read(boardId)),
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
        getBoardStore(namespace, boardId).write(boardId, items),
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
      runBoardOperation(() => {
        const store = getBoardStore(namespace, boardId);
        return mode === undefined
          ? store.read(boardId)
          : store.layout(boardId, mode);
      }),
  );
};

export const handleMcpPost = async (
  request: Request,
  env: McpEnv,
): Promise<Response> => {
  const server = new McpServer({
    name: "excalidraw-board",
    version: "1.0.0",
  });
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });

  registerBoardTools(server, env.BOARD_STORE);
  registerCodeTools(server, env, toToolResult);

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
