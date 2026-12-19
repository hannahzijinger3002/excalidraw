import { verifyBearerAuth } from "./auth";
import { handleChatRequest } from "./chat";
import { parseBoardId } from "./board-types";
import { handleMcpPost } from "./mcp";
import {
  ApiError,
  CODE_SERVER_PORT,
  DEFAULT_OPENLABS_API_URL,
  ensureCodeServerRunning,
  ensureSandboxStarted,
  openlabsFetch,
  remainingMs,
} from "./openlabs";

import type { BoardStore } from "./board-store";
import type { ToolLogStore } from "./tool-log";
import type { PreviewLink } from "./openlabs";

const TOTAL_TIMEOUT_MS = 150_000;

interface Env {
  ASSETS: {
    fetch(input: Request | URL | string, init?: RequestInit): Promise<Response>;
  };
  OPENLABS_TOKEN?: string;
  OPENLABS_API_URL?: string;
  BOARD_STORE: DurableObjectNamespace<BoardStore>;
  TOOL_LOG_STORE?: DurableObjectNamespace<ToolLogStore>;
  MCP_KEY?: string;
  CHAT_PASSWORD?: string;
  CHAT_API_URL?: string;
  CHAT_API_KEY?: string;
  CHAT_MODEL?: string;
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

const errorResponse = (error: ApiError, headers?: Record<string, string>) =>
  jsonResponse(
    {
      error: error.message,
      code: error.code,
      retryable: error.retryable,
    },
    error.status,
    {
      ...(error.status === 405 ? { Allow: "POST" } : {}),
      ...(error.retryAfterSeconds !== undefined
        ? { "Retry-After": String(error.retryAfterSeconds) }
        : {}),
      ...headers,
    },
  );

const createVSCodePreview = async (env: Env): Promise<PreviewLink> => {
  const token = env.OPENLABS_TOKEN;
  if (!token || !token.startsWith("plk_")) {
    throw new ApiError(
      500,
      "SERVER_CONFIG_ERROR",
      "Server configuration error",
    );
  }
  const apiBase = (env.OPENLABS_API_URL || DEFAULT_OPENLABS_API_URL).replace(
    /\/+$/,
    "",
  );
  const deadline = Date.now() + TOTAL_TIMEOUT_MS;

  await ensureSandboxStarted(apiBase, token, deadline);
  await ensureCodeServerRunning(apiBase, token, deadline);

  const preview = await openlabsFetch<PreviewLink>(
    apiBase,
    token,
    "POST",
    "/sandbox/preview",
    { port: CODE_SERVER_PORT },
    remainingMs(deadline, "CODE_SERVER_START_TIMEOUT"),
  );

  if (
    !preview ||
    typeof preview.url !== "string" ||
    !preview.url.startsWith("https://") ||
    (typeof preview.expiresAt !== "string" &&
      (typeof preview.expiresAt !== "number" ||
        !Number.isFinite(preview.expiresAt)))
  ) {
    throw new ApiError(
      502,
      "OPENLABS_INVALID_RESPONSE",
      "OpenLabs returned an invalid preview response",
      true,
      5,
    );
  }

  return { url: preview.url, expiresAt: preview.expiresAt };
};

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const { pathname } = new URL(request.url);

    if (pathname === "/api" || pathname.startsWith("/api/")) {
      if (pathname === "/api/chat") {
        return handleChatRequest(request, env);
      }

      if (pathname === "/api/mcp") {
        if (request.method !== "POST") {
          return errorResponse(
            new ApiError(405, "METHOD_NOT_ALLOWED", "Method not allowed"),
            { Allow: "POST" },
          );
        }

        const auth = await verifyBearerAuth(
          request.headers.get("Authorization"),
          env.MCP_KEY,
        );
        if (!auth.ok) {
          return errorResponse(
            new ApiError(401, "UNAUTHORIZED", "Unauthorized"),
            { "WWW-Authenticate": "Bearer" },
          );
        }

        try {
          return await handleMcpPost(request, env);
        } catch {
          console.error("Unexpected error in MCP request");
          return errorResponse(
            new ApiError(
              500,
              "INTERNAL_ERROR",
              "Internal server error",
              true,
              5,
            ),
          );
        }
      }

      if (pathname === "/api/board") {
        if (request.method !== "GET") {
          return errorResponse(
            new ApiError(405, "METHOD_NOT_ALLOWED", "Method not allowed"),
            { Allow: "GET" },
          );
        }

        const boardId = new URL(request.url).searchParams.get("boardId");
        if (boardId === null) {
          return errorResponse(
            new ApiError(
              400,
              "INVALID_BOARD_ID",
              "boardId query parameter is required",
            ),
          );
        }

        const parsedBoardId = parseBoardId(boardId);
        if (!parsedBoardId.ok) {
          return errorResponse(
            new ApiError(400, "INVALID_BOARD_ID", parsedBoardId.message),
          );
        }

        try {
          const store = env.BOARD_STORE.get(
            env.BOARD_STORE.idFromName(parsedBoardId.value),
          );
          const result = await store.read(parsedBoardId.value);
          if (!result.ok) {
            return jsonResponse(result, 400);
          }

          const etag = `"${result.board.boardId}-v${result.board.version}"`;
          const ifNoneMatch = request.headers.get("If-None-Match");
          const candidates = ifNoneMatch
            ?.split(",")
            .map((value) => value.trim().replace(/^W\//, ""));
          const isNotModified =
            candidates?.includes(etag) || candidates?.includes("*");

          if (isNotModified) {
            return new Response(null, {
              status: 304,
              headers: {
                ETag: etag,
                "Cache-Control": "no-store",
              },
            });
          }

          return jsonResponse(result, 200, { ETag: etag });
        } catch {
          console.error("Unexpected error in board read request");
          return errorResponse(
            new ApiError(
              500,
              "INTERNAL_ERROR",
              "Internal server error",
              true,
              5,
            ),
          );
        }
      }

      if (pathname !== "/api/vscode") {
        return errorResponse(new ApiError(404, "NOT_FOUND", "Not found"));
      }
      if (request.method !== "POST") {
        return errorResponse(
          new ApiError(405, "METHOD_NOT_ALLOWED", "Method not allowed"),
        );
      }

      try {
        const preview = await createVSCodePreview(env);
        return jsonResponse(preview);
      } catch (error) {
        if (error instanceof ApiError) {
          if (error.status >= 500) {
            console.error("VS Code preview request failed", {
              code: error.code,
              status: error.status,
            });
          }
          return errorResponse(error);
        }
        console.error("Unexpected error in VS Code preview request");
        return errorResponse(
          new ApiError(500, "INTERNAL_ERROR", "Internal server error", true, 5),
        );
      }
    }

    return env.ASSETS.fetch(request);
  },
};

export { BoardStore } from "./board-store";
export { ToolLogStore } from "./tool-log";
