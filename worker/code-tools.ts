import { z } from "zod";

import { ToolRejectedError, withToolHooks } from "./tool-hooks";

import {
  ApiError,
  CODE_SERVER_BIN,
  DEFAULT_OPENLABS_API_URL,
  ensureCodeServerRunning,
  ensureSandboxStarted,
  getExitCode,
  openlabsFetch,
} from "./openlabs";

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ToolHooksContext } from "./tool-hooks";

import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

import type { ErrorCode, ExecResult } from "./openlabs";

export interface CodeToolsEnv {
  OPENLABS_TOKEN?: string;
  OPENLABS_API_URL?: string;
}

const SETUP_TOTAL_TIMEOUT_MS = 300_000;
const CODE_TOOLS_EXEC_HTTP_TIMEOUT_MS = 30_000;
const MAX_WRITE_CONTENT_CHARS = 100_000;
const MAX_OUTPUT_CHARS = 32_000;
const CODE_RUN_POLL_INTERVAL_MS = 1_000;
const CODE_RUN_MAX_POLL_MS = 65_000;
const CPU_CHECK_TIMEOUT_SECONDS = 10;
const CPU_BUSY_THRESHOLD = 0.8;

const PATH_PATTERN = /^[A-Za-z0-9._\-/]+$/;

const relativePathSchema = z
  .string()
  .min(1, "path must not be empty")
  .max(200, "path exceeds 200 characters")
  .regex(PATH_PATTERN, "path contains forbidden characters")
  .superRefine((value, ctx) => {
    if (value.startsWith("/")) {
      ctx.addIssue({
        code: "custom",
        message: "absolute paths are not allowed",
      });
    }
    if (value.endsWith("/")) {
      ctx.addIssue({
        code: "custom",
        message: "path must not end with a slash",
      });
    }
    const segments = value.split("/");
    if (segments.some((segment) => segment.length === 0)) {
      ctx.addIssue({
        code: "custom",
        message: "path contains an empty segment",
      });
    }
    if (segments.includes("..")) {
      ctx.addIssue({
        code: "custom",
        message: "path must not contain '..' segments",
      });
    }
  });

export const editorSetupInputSchema = z.object({}).strict();

export const codeWriteInputSchema = z
  .object({
    path: relativePathSchema,
    content: z
      .string()
      .max(
        MAX_WRITE_CONTENT_CHARS,
        "content exceeds the 100000 character limit",
      ),
  })
  .strict();

export const codeOpenInputSchema = z
  .object({ path: relativePathSchema })
  .strict();

export const codeRunInputSchema = z
  .object({
    command: z
      .string()
      .min(1, "command must not be empty")
      .max(4000, "command exceeds 4000 characters"),
    timeoutMs: z.number().int().min(1000).max(60000).default(30000),
  })
  .strict();

const toBase64 = (text: string): string => {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary);
};

const shellQuote = (value: string): string =>
  `'${value.replace(/'/g, `'\\''`)}'`;

// 仅接收已校验的相对片段或 UUID；双引号保证 $HOME 展开。
const homePath = (relative: string): string => `"$HOME/${relative}"`;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const sleep = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

interface OpenLabsConfig {
  apiBase: string;
  token: string;
}

const getOpenLabsConfig = (env: CodeToolsEnv): OpenLabsConfig => {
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
  return { apiBase, token };
};

// 白名单键：仅对这些字段做字符串、字符串数组与一层嵌套对象提取；
// 不做任意键搜索或无限递归，避免把上游未知内容带入结果。
const OUTPUT_FIELD_KEYS = [
  "stdout",
  "stderr",
  "result",
  "message",
  "log",
  "logs",
  "data",
  "text",
] as const;

const collectOutputText = (
  value: unknown,
  depth: number,
  seen: Set<string>,
  parts: string[],
): void => {
  if (typeof value === "string") {
    if (value.length > 0 && !seen.has(value)) {
      seen.add(value);
      parts.push(value);
    }
    return;
  }
  if (depth >= 1) {
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      collectOutputText(item, depth, seen, parts);
    }
    return;
  }
  if (isRecord(value)) {
    for (const key of ["output", ...OUTPUT_FIELD_KEYS] as const) {
      if (key in value) {
        collectOutputText(value[key], depth + 1, seen, parts);
      }
    }
  }
};

const extractOutput = (result: unknown): string => {
  if (!isRecord(result)) {
    return "";
  }
  // 既有优先级：非空字符串 output 直接使用，不与 stdout/stderr 拼接。
  if (typeof result.output === "string" && result.output.length > 0) {
    return result.output;
  }
  const seen = new Set<string>();
  const parts: string[] = [];
  for (const key of ["output", ...OUTPUT_FIELD_KEYS] as const) {
    if (key in result) {
      collectOutputText(result[key], 0, seen, parts);
    }
  }
  return parts.join("");
};

interface RawExec {
  exitCode: number | null;
  output: string;
}

const execRaw = async (
  config: OpenLabsConfig,
  command: string,
  timeoutSeconds: number,
): Promise<RawExec> => {
  const httpTimeoutMs = Math.max(
    CODE_TOOLS_EXEC_HTTP_TIMEOUT_MS,
    (timeoutSeconds + 5) * 1000,
  );
  const result = await openlabsFetch<ExecResult>(
    config.apiBase,
    config.token,
    "POST",
    "/sandbox/exec",
    { command, timeout: timeoutSeconds },
    httpTimeoutMs,
  );
  return { exitCode: getExitCode(result), output: extractOutput(result) };
};

const execChecked = async (
  config: OpenLabsConfig,
  command: string,
  timeoutSeconds: number,
  code: ErrorCode,
  message: string,
): Promise<void> => {
  const { exitCode } = await execRaw(config, command, timeoutSeconds);
  if (exitCode !== 0) {
    throw new ApiError(502, code, message);
  }
};

// 只读 cgroup v2：不用 nproc/free//proc/loadavg 的宿主机数据。
// 任何无法确认空闲的情况都判 CPU_CHECK_FAILED（fail-closed），无 env 开关。
const CPU_CHECK_COMMAND = [
  "cpu_max=$(cat /sys/fs/cgroup/cpu.max 2>/dev/null)",
  "usage_before=$(awk '$1 == \"usage_usec\" { print $2 }' /sys/fs/cgroup/cpu.stat 2>/dev/null)",
  "nanos_before=$(date +%s%N)",
  "sleep 1",
  "usage_after=$(awk '$1 == \"usage_usec\" { print $2 }' /sys/fs/cgroup/cpu.stat 2>/dev/null)",
  "nanos_after=$(date +%s%N)",
  'if [ -z "$cpu_max" ] || [ -z "$usage_before" ] || [ -z "$usage_after" ] || [ -z "$nanos_before" ] || [ -z "$nanos_after" ]; then echo CPU_CHECK_FAILED; exit 0; fi',
  `quota=\${cpu_max%% *}`,
  `period=\${cpu_max##* }`,
  `if [ "$cpu_max" != "$quota $period" ] || [ "$period" != "\${period%% *}" ]; then echo CPU_CHECK_FAILED; exit 0; fi`,
  'if [ "$quota" = "max" ]; then echo CPU_CHECK_FAILED; exit 0; fi',
  'case "$quota$period$usage_before$usage_after$nanos_before$nanos_after" in *[!0-9]*) echo CPU_CHECK_FAILED; exit 0 ;; esac',
  `elapsed=$((nanos_after - nanos_before))`,
  'if [ "$quota" -le 0 ] || [ "$period" -le 0 ] || [ "$elapsed" -le 0 ]; then echo CPU_CHECK_FAILED; exit 0; fi',
  'if [ "$usage_after" -lt "$usage_before" ]; then echo CPU_CHECK_FAILED; exit 0; fi',
  `awk -v u1="$usage_before" -v u2="$usage_after" -v q="$quota" -v p="$period" -v e="$elapsed" 'BEGIN { delta = u2 - u1; frac = (delta * 1000 / e) / (q / p); if (frac >= ${CPU_BUSY_THRESHOLD}) print "CPU_BUSY"; else print "CPU_OK"; }'`,
].join("\n");

type CpuCheckExec = Awaited<ReturnType<typeof execRaw>>;

const checkSandboxCpu = async (config: OpenLabsConfig): Promise<void> => {
  const toCheckFailed = (): ApiError =>
    new ApiError(
      502,
      "CPU_CHECK_FAILED",
      "CPU check failed; retry shortly",
      true,
      5,
    );
  let result: CpuCheckExec;
  try {
    result = await execRaw(
      config,
      CPU_CHECK_COMMAND,
      CPU_CHECK_TIMEOUT_SECONDS,
    );
  } catch {
    throw toCheckFailed();
  }
  // 显式要求退出码为 0：即使输出恰为 CPU_OK，非零退出也判检查失败。
  if (getExitCode(result) !== 0) {
    throw toCheckFailed();
  }
  const verdict = extractOutput(result).trim();
  if (verdict === "CPU_BUSY") {
    throw new ToolRejectedError(
      "CPU_BUSY",
      "Sandbox CPU is busy; retry shortly",
    );
  }
  if (verdict !== "CPU_OK") {
    throw toCheckFailed();
  }
};

const SECRET_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\bplk_[A-Za-z0-9_-]{8,}\b/g, "[REDACTED]"],
  [/\bsk-[A-Za-z0-9_-]{8,}\b/g, "[REDACTED]"],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, "[REDACTED]"],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, "[REDACTED]"],
  [
    /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
    "[REDACTED]",
  ],
  [
    /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/g,
    "[REDACTED]",
  ],
];

const sanitizeOutput = (text: string): string => {
  let sanitized = text;
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    sanitized = sanitized.replace(pattern, replacement);
  }
  return sanitized.length > MAX_OUTPUT_CHARS
    ? sanitized.slice(0, MAX_OUTPUT_CHARS)
    : sanitized;
};

const SETTINGS_MERGE_SCRIPT = `import json
import os

settings_path = os.path.expanduser("~/.local/share/code-server/User/settings.json")
os.makedirs(os.path.dirname(settings_path), exist_ok=True)
try:
    with open(settings_path, "r", encoding="utf-8") as handle:
        parsed = json.load(handle)
except FileNotFoundError:
    parsed = {}
except (ValueError, UnicodeDecodeError):
    print("INVALID_SETTINGS")
    raise SystemExit(2)
if not isinstance(parsed, dict):
    print("INVALID_SETTINGS")
    raise SystemExit(2)
existing = parsed
profiles = existing.get("terminal.integrated.profiles.linux")
if profiles is not None and not isinstance(profiles, dict):
    print("INVALID_SETTINGS")
    raise SystemExit(2)
existing["terminal.integrated.defaultProfile.linux"] = "tmux"
if not isinstance(profiles, dict):
    profiles = {}
profiles["tmux"] = {"path": "tmux", "args": ["new-session", "-A", "-s", "main"]}
existing["terminal.integrated.profiles.linux"] = profiles
with open(settings_path, "w", encoding="utf-8") as handle:
    json.dump(existing, handle, indent=2, ensure_ascii=False)
print("SETTINGS_OK")
`;

const editorSetup = async (env: CodeToolsEnv): Promise<{ ok: true }> => {
  const config = getOpenLabsConfig(env);
  const deadline = Date.now() + SETUP_TOTAL_TIMEOUT_MS;
  const setupMessage = "Failed to set up the editor environment";

  await ensureSandboxStarted(config.apiBase, config.token, deadline);
  await ensureCodeServerRunning(config.apiBase, config.token, deadline);

  await execChecked(
    config,
    "command -v tmux >/dev/null 2>&1 || { sudo apt-get update && sudo apt-get install -y tmux; }",
    240,
    "EDITOR_SETUP_FAILED",
    setupMessage,
  );

  const settings = await execRaw(
    config,
    `printf '%s' ${shellQuote(
      toBase64(SETTINGS_MERGE_SCRIPT),
    )} | base64 -d | python3 -`,
    30,
  );
  if (settings.exitCode !== 0) {
    throw new ApiError(502, "EDITOR_SETUP_FAILED", setupMessage);
  }

  await execChecked(
    config,
    'mkdir -p "$HOME/project"',
    15,
    "EDITOR_SETUP_FAILED",
    setupMessage,
  );
  await execChecked(
    config,
    "tmux has-session -t main 2>/dev/null || tmux new-session -d -s main",
    15,
    "EDITOR_SETUP_FAILED",
    setupMessage,
  );

  return { ok: true };
};

const codeWrite = async (
  env: CodeToolsEnv,
  path: string,
  content: string,
): Promise<{ ok: true }> => {
  const config = getOpenLabsConfig(env);
  const segments = path.split("/");
  const parent = segments.slice(0, -1).join("/");
  const mkdirTarget = parent
    ? homePath(`project/${parent}`)
    : homePath("project");
  const target = homePath(`project/${path}`);
  const command =
    `mkdir -p ${mkdirTarget} && printf '%s' ${shellQuote(toBase64(content))} ` +
    `| base64 -d > ${target}`;
  await execChecked(
    config,
    command,
    30,
    "CODE_WRITE_FAILED",
    "Failed to write the file",
  );
  return { ok: true };
};

const codeOpen = async (
  env: CodeToolsEnv,
  path: string,
): Promise<{ ok: true }> => {
  const config = getOpenLabsConfig(env);
  const target = homePath(`project/${path}`);
  const command = [
    "SOCK=$(ls -1t /tmp/vscode-ipc-*.sock 2>/dev/null | head -n 1)",
    'if [ -z "$SOCK" ]; then exit 3; fi',
    `VSCODE_IPC_HOOK_CLI="$SOCK" "${CODE_SERVER_BIN}" --reuse-window ${target}`,
  ].join(" && ");
  await execChecked(
    config,
    command,
    30,
    "CODE_OPEN_FAILED",
    "Failed to open the file in the editor",
  );
  return { ok: true };
};

type CodeRunResult =
  | {
      ok: true;
      finished: true;
      runId: string;
      exitCode: number;
      output: string;
    }
  | { ok: true; finished: false; runId: string };

const codeRun = async (
  env: CodeToolsEnv,
  command: string,
  timeoutMs: number,
): Promise<CodeRunResult> => {
  const config = getOpenLabsConfig(env);
  const runId = crypto.randomUUID();
  const scriptPath = homePath(`.mcp-runs/${runId}.sh`);
  const logPath = homePath(`.mcp-runs/${runId}.log`);
  const exitPath = homePath(`.mcp-runs/${runId}.exit`);
  const script = [
    "#!/bin/bash",
    `cd "$HOME/project" || { printf '%s' '97' > ${exitPath}; exit 97; }`,
    `( ${command} ) 2>&1 | tee ${logPath}`,
    `printf '%s' "\${PIPESTATUS[0]}" > ${exitPath}`,
  ].join("\n");

  const runMessage = "Failed to start the command";
  await execChecked(
    config,
    'mkdir -p "$HOME/.mcp-runs"',
    15,
    "CODE_RUN_FAILED",
    runMessage,
  );
  await execChecked(
    config,
    `printf '%s' ${shellQuote(
      toBase64(script),
    )} | base64 -d > ${scriptPath} && chmod +x ${scriptPath}`,
    15,
    "CODE_RUN_FAILED",
    runMessage,
  );

  const terminalCommand = `bash ${scriptPath}`;
  await execChecked(
    config,
    `tmux send-keys -t main ${shellQuote(terminalCommand)} Enter`,
    15,
    "CODE_RUN_FAILED",
    runMessage,
  );

  const pollDeadline =
    Date.now() + Math.min(timeoutMs + 5000, CODE_RUN_MAX_POLL_MS);
  while (Date.now() <= pollDeadline) {
    const probe = await execRaw(
      config,
      `cat ${exitPath} 2>/dev/null || true`,
      10,
    );
    const trimmed = probe.output.trim();
    if (/^\d+$/.test(trimmed)) {
      const exitCode = Number(trimmed);
      // shell 退出码限制在 0–255；不安全整数或超范围时继续轮询，不伪造退出码。
      if (Number.isSafeInteger(exitCode) && exitCode >= 0 && exitCode <= 255) {
        const log = await execRaw(
          config,
          `cat ${logPath} 2>/dev/null || true`,
          15,
        );
        return {
          ok: true,
          finished: true,
          runId,
          exitCode,
          output: sanitizeOutput(log.output),
        };
      }
    }
    await sleep(CODE_RUN_POLL_INTERVAL_MS);
  }

  return { ok: true, finished: false, runId };
};

type CodeFailure = { ok: false; code: ErrorCode; message: string };

const toCodeResult = (error: unknown): CodeFailure => {
  if (error instanceof ApiError) {
    return { ok: false, code: error.code, message: error.message };
  }
  return {
    ok: false,
    code: "INTERNAL_ERROR",
    message: "Internal server error",
  };
};

const runSafely = async <T>(
  operation: () => Promise<T>,
): Promise<T | CodeFailure> => {
  try {
    return await operation();
  } catch (error) {
    return toCodeResult(error);
  }
};

export type CodeToolResultConverter = (result: unknown) => CallToolResult;

export const registerCodeTools = (
  server: McpServer,
  env: CodeToolsEnv,
  toToolResult: CodeToolResultConverter,
  hooks: ToolHooksContext,
): void => {
  const { client, writer } = hooks;
  server.registerTool(
    "editor_setup",
    {
      title: "Set up cloud editor",
      description:
        "Ensure the cloud sandbox and code-server are running, tmux is installed, " +
        "the code-server Linux terminal defaults to 'tmux new-session -A -s main', " +
        "~/project exists, and a detached tmux session named main exists. " +
        "Idempotent; call before other code tools.",
      inputSchema: editorSetupInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () =>
      toToolResult(
        await runSafely(() =>
          withToolHooks({
            name: "editor_setup",
            client,
            writer,
            handler: () => editorSetup(env),
          }),
        ),
      ),
  );

  server.registerTool(
    "code_write",
    {
      title: "Write project file",
      description:
        "Write content to ~/project/<path> in the cloud sandbox, creating parent " +
        "directories as needed. path is a relative project path (letters, digits, dot, " +
        "underscore, hyphen, slash; no absolute paths, no '..', no trailing slash). " +
        "Content is plain text; the server encodes it safely.",
      inputSchema: codeWriteInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ path, content }) =>
      toToolResult(
        await runSafely(() =>
          withToolHooks({
            name: "code_write",
            client,
            writer,
            handler: () => codeWrite(env, path, content),
          }),
        ),
      ),
  );

  server.registerTool(
    "code_open",
    {
      title: "Open file in cloud editor",
      description:
        "Open ~/project/<path> in the running code-server using the latest " +
        "/tmp/vscode-ipc-*.sock and --reuse-window. Requires editor_setup to have run.",
      inputSchema: codeOpenInputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ path }) =>
      toToolResult(
        await runSafely(() =>
          withToolHooks({
            name: "code_open",
            client,
            writer,
            handler: () => codeOpen(env, path),
          }),
        ),
      ),
  );

  server.registerTool(
    "code_run",
    {
      title: "Run command in project",
      description:
        "Run a shell command inside ~/project in the shared tmux session named main, " +
        "streaming combined output to a log. Returns runId, exitCode and filtered, " +
        "truncated output when the run finishes within the wait budget; returns " +
        "finished=false with runId on timeout.",
      inputSchema: codeRunInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({ command, timeoutMs }) =>
      toToolResult(
        await runSafely(() =>
          withToolHooks({
            name: "code_run",
            client,
            writer,
            before: () => checkSandboxCpu(getOpenLabsConfig(env)),
            handler: () => codeRun(env, command, timeoutMs),
          }),
        ),
      ),
  );
};
