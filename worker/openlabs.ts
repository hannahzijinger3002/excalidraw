export type ErrorCode =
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
  | "EDITOR_SETUP_FAILED"
  | "CODE_WRITE_FAILED"
  | "CODE_OPEN_FAILED"
  | "CODE_RUN_FAILED"
  | "CPU_BUSY"
  | "CPU_CHECK_FAILED"
  | "INTERNAL_ERROR";

export class ApiError extends Error {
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

export const DEFAULT_OPENLABS_API_URL =
  "https://openlabs.live/api/builder-sandbox/v1";
const DEFAULT_FETCH_TIMEOUT_MS = 30_000;
const CODE_SERVER_VERSION = "4.146.0";
export const CODE_SERVER_PORT = 8080;
export const CODE_SERVER_BIN = `$HOME/.local/lib/code-server-${CODE_SERVER_VERSION}-linux-amd64/bin/code-server`;

const START_POLL_TIMEOUT_MS = 90_000;
const READY_POLL_TIMEOUT_MS = 20_000;
const POLL_INTERVAL_MS = 3_000;
const READY_POLL_INTERVAL_MS = 2_000;
const INSTALL_TIMEOUT_SECONDS = 120;

const TERMINAL_SANDBOX_STATES = new Set(["deleted", "error", "build_failed"]);

export interface SandboxStatus {
  sandbox: {
    state?: string;
    createdAt?: string;
  } | null;
}

export interface ExecResult {
  exitCode?: number | null;
  exit_code?: number | null;
}

export interface PreviewLink {
  url: string;
  expiresAt: string | number;
}

const sleep = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

export const getExitCode = (result: ExecResult): number | null =>
  result.exitCode ?? result.exit_code ?? null;

export const remainingMs = (deadline: number, code: ErrorCode): number => {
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

export const openlabsFetch = async <T>(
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

export const ensureSandboxStarted = async (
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

export const ensureCodeServerRunning = async (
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
