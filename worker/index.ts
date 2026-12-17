import { verifyBearerAuth } from "./auth";
import { handleChatRequest } from "./chat";
import { parseBoardId } from "./board-types";
import { handleMcpPost } from "./mcp";

import type { BoardStore } from "./board-store";

const DEFAULT_OPENLABS_API_URL = "https://openlabs.live/api/builder-sandbox/v1";
const CODE_SERVER_VERSION = "4.146.0";
const CODE_SERVER_PORT = 8080;
const CODE_SERVER_BIN = `$HOME/.local/lib/code-server-${CODE_SERVER_VERSION}-linux-amd64/bin/code-server`;

const TOTAL_TIMEOUT_MS = 150_000;
const START_POLL_TIMEOUT_MS = 90_000;
const READY_POLL_TIMEOUT_MS = 20_000;
const POLL_INTERVAL_MS = 3_000;
const READY_POLL_INTERVAL_MS = 2_000;
const INSTALL_TIMEOUT_SECONDS = 120;
const DEFAULT_FETCH_TIMEOUT_MS = 30_000;

const TERMINAL_SANDBOX_STATES = new Set(["deleted", "error", "build_failed"]);

type ErrorCode =
  | "SERVER_CONFIG_ERROR"
  | "NOT_FOUND"
  | "METHOD_NOT_ALLOWED"
  | "UNAUTHORIZED"
  | "INVALID_BOARD_ID"
  | "SANDBOX_START_FAILED"
  | "SANDBOX_START_TIMEOUT"
  | "CODE_SERVER_INSTALL_FAILED"
  | "CODE_SERVER_START_TIMEOUT"
  | "OPENLABS_AUTH_FAILED"
  | "OPENLABS_NOT_FOUND"
  | "OPENLABS_CONFLICT"
  | "OPENLABS_RATE_LIMITED"
  | "OPENLABS_UNAVAILABLE"
  | "OPENLABS_TIMEOUT"
  | "OPENLABS_UPSTREAM_ERROR"
  | "OPENLABS_INVALID_RESPONSE"
  | "INTERNAL_ERROR";

interface Env {
  ASSETS: {
    fetch(input: Request | URL | string, init?: RequestInit): Promise<Response>;
  };
  OPENLABS_TOKEN?: string;
  OPENLABS_API_URL?: string;
  BOARD_STORE: DurableObjectNamespace<BoardStore>;
  MCP_KEY?: string;
  CHAT_PASSWORD?: string;
  CHAT_API_URL?: string;
  CHAT_API_KEY?: string;
  CHAT_MODEL?: string;
}

interface SandboxStatus {
  sandbox: {
    state?: string;
    createdAt?: string;
  } | null;
}

interface ExecResult {
  exitCode?: number | null;
  exit_code?: number | null;
}

interface PreviewLink {
  url: string;
  expiresAt: string | number;
}

class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: ErrorCode,
    message: string,
    readonly retryable = false,
    readonly retryAfterSeconds?: number,
  ) {
    super(message);
  }
}

const sleep = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

const getExitCode = (result: ExecResult): number | null =>
  result.exitCode ?? result.exit_code ?? null;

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

const remainingMs = (deadline: number, code: ErrorCode): number => {
  const remaining = deadline - Date.now();
  if (remaining <= 0) {
    throw new ApiError(
      504,
      code,
      "Operation timed out; retry shortly",
      true,
      5,
    );
  }
  return remaining;
};

const mapOpenLabsError = (response: Response): ApiError => {
  void response.body?.cancel().catch(() => undefined);

  switch (response.status) {
    case 401:
    case 403:
      return new ApiError(
        502,
        "OPENLABS_AUTH_FAILED",
        "OpenLabs rejected the server credentials",
      );
    case 404:
      return new ApiError(
        502,
        "OPENLABS_NOT_FOUND",
        "OpenLabs resource was not found",
      );
    case 409:
      return new ApiError(
        409,
        "OPENLABS_CONFLICT",
        "Sandbox is busy or in a conflicting state; retry shortly",
        true,
        5,
      );
    case 429:
      return new ApiError(
        429,
        "OPENLABS_RATE_LIMITED",
        "OpenLabs rate limit or usage quota exceeded",
        true,
        60,
      );
    case 503:
      return new ApiError(
        503,
        "OPENLABS_UNAVAILABLE",
        "OpenLabs is temporarily unavailable",
        true,
        10,
      );
    default:
      return new ApiError(
        502,
        "OPENLABS_UPSTREAM_ERROR",
        `OpenLabs request failed with status ${response.status}`,
        response.status >= 500,
        response.status >= 500 ? 10 : undefined,
      );
  }
};

const openlabsFetch = async <T>(
  apiBase: string,
  token: string,
  method: "GET" | "POST",
  path: "/sandbox" | "/sandbox/exec" | "/sandbox/preview",
  body?: Record<string, unknown>,
  timeoutMs = DEFAULT_FETCH_TIMEOUT_MS,
): Promise<T> => {
  let response: Response;
  try {
    response = await fetch(`${apiBase}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(Math.max(1, timeoutMs)),
    });
  } catch (error) {
    const timedOut =
      error instanceof DOMException &&
      (error.name === "TimeoutError" || error.name === "AbortError");
    console.warn("OpenLabs request error", { method, path, timedOut });
    throw new ApiError(
      timedOut ? 504 : 502,
      timedOut ? "OPENLABS_TIMEOUT" : "OPENLABS_UPSTREAM_ERROR",
      timedOut
        ? "OpenLabs request timed out; retry shortly"
        : "Failed to reach OpenLabs",
      true,
      timedOut ? 5 : 10,
    );
  }

  if (!response.ok) {
    console.warn("OpenLabs HTTP error", {
      method,
      path,
      status: response.status,
    });
    throw mapOpenLabsError(response);
  }

  try {
    return (await response.json()) as T;
  } catch {
    throw new ApiError(
      502,
      "OPENLABS_INVALID_RESPONSE",
      "OpenLabs returned an invalid response",
      true,
      5,
    );
  }
};

const ensureSandboxStarted = async (
  apiBase: string,
  token: string,
  deadline: number,
): Promise<void> => {
  const status = await openlabsFetch<SandboxStatus>(
    apiBase,
    token,
    "GET",
    "/sandbox",
    undefined,
    remainingMs(deadline, "SANDBOX_START_TIMEOUT"),
  );
  let state = status.sandbox?.state ?? null;

  if (state === null || state === "stopped") {
    const started = await openlabsFetch<SandboxStatus>(
      apiBase,
      token,
      "POST",
      "/sandbox",
      undefined,
      remainingMs(deadline, "SANDBOX_START_TIMEOUT"),
    );
    state = started.sandbox?.state ?? null;
  }

  const startDeadline = Math.min(deadline, Date.now() + START_POLL_TIMEOUT_MS);
  while (state !== "started") {
    if (state !== null && TERMINAL_SANDBOX_STATES.has(state)) {
      throw new ApiError(
        409,
        "SANDBOX_START_FAILED",
        "Sandbox entered a failed state",
        true,
        10,
      );
    }
    const remaining = startDeadline - Date.now();
    if (remaining <= 0) {
      throw new ApiError(
        504,
        "SANDBOX_START_TIMEOUT",
        "Sandbox is still starting; retry shortly",
        true,
        5,
      );
    }
    await sleep(Math.min(POLL_INTERVAL_MS, remaining));
    const next = await openlabsFetch<SandboxStatus>(
      apiBase,
      token,
      "GET",
      "/sandbox",
      undefined,
      remainingMs(deadline, "SANDBOX_START_TIMEOUT"),
    );
    state = next.sandbox?.state ?? null;
  }
};

const ensureCodeServerRunning = async (
  apiBase: string,
  token: string,
  deadline: number,
): Promise<void> => {
  const installCommand = `if [ ! -x "${CODE_SERVER_BIN}" ]; then
  curl -fsSL -o /tmp/cs.tgz \\
    https://github.com/coder/code-server/releases/download/v${CODE_SERVER_VERSION}/code-server-${CODE_SERVER_VERSION}-linux-amd64.tar.gz &&
    mkdir -p "$HOME/.local/lib" &&
    tar -xzf /tmp/cs.tgz -C "$HOME/.local/lib"
fi`;

  const install = await openlabsFetch<ExecResult>(
    apiBase,
    token,
    "POST",
    "/sandbox/exec",
    { command: installCommand, timeout: INSTALL_TIMEOUT_SECONDS },
    Math.min(
      remainingMs(deadline, "CODE_SERVER_START_TIMEOUT"),
      (INSTALL_TIMEOUT_SECONDS + 30) * 1000,
    ),
  );
  const installExitCode = getExitCode(install);
  if (installExitCode !== 0) {
    console.error("code-server install failed", {
      exitCode: installExitCode,
    });
    throw new ApiError(
      502,
      "CODE_SERVER_INSTALL_FAILED",
      "Failed to install code-server; retry shortly",
      true,
      10,
    );
  }

  const startCommand = `if ! curl -fsS http://127.0.0.1:${CODE_SERVER_PORT}/ >/dev/null 2>&1; then
  "${CODE_SERVER_BIN}" \\
    --bind-addr 0.0.0.0:${CODE_SERVER_PORT} \\
    --auth none \\
    --disable-workspace-trust \\
    "$HOME"
fi`;
  await openlabsFetch<ExecResult>(
    apiBase,
    token,
    "POST",
    "/sandbox/exec",
    { command: startCommand, background: true },
    remainingMs(deadline, "CODE_SERVER_START_TIMEOUT"),
  );

  const readyDeadline = Math.min(deadline, Date.now() + READY_POLL_TIMEOUT_MS);
  while (Date.now() < readyDeadline) {
    const probe = await openlabsFetch<ExecResult>(
      apiBase,
      token,
      "POST",
      "/sandbox/exec",
      {
        command: `curl -fsS -o /dev/null http://127.0.0.1:${CODE_SERVER_PORT}/`,
        timeout: 10,
      },
      Math.min(remainingMs(deadline, "CODE_SERVER_START_TIMEOUT"), 20_000),
    );
    if (getExitCode(probe) === 0) {
      return;
    }
    const remaining = readyDeadline - Date.now();
    if (remaining > 0) {
      await sleep(Math.min(READY_POLL_INTERVAL_MS, remaining));
    }
  }

  throw new ApiError(
    504,
    "CODE_SERVER_START_TIMEOUT",
    "code-server is still starting; retry shortly",
    true,
    5,
  );
};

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
          return await handleMcpPost(request, env.BOARD_STORE);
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
