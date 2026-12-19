import type { ToolLogWriter, ToolRunStatus } from "./tool-log";

export const MCP_CLIENT_HEADER = "X-Excalidraw-MCP-Client";

// 仅用于调用统计的客户端白名单；不作为鉴权或安全边界。
// 其他客户端的标识在对应安装阶段再加白名单。
const KNOWN_MCP_CLIENTS = new Set([
  "chat",
  "claude-code",
  "codex",
  "kimi",
  "github-actions",
]);

export const normalizeMcpClient = (value: string | null): string =>
  value !== null && KNOWN_MCP_CLIENTS.has(value) ? value : "direct";

// before-hook 以该错误拒绝工具调用：返回固定安全结果，日志记 rejected。
export class ToolRejectedError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "ToolRejectedError";
  }
}

export interface ToolHooksContext {
  client: string;
  writer?: ToolLogWriter;
}

interface WithToolHooksOptions {
  name: string;
  client: string;
  writer?: ToolLogWriter;
  before?: () => Promise<void>;
  handler: () => Promise<unknown>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

// 日志只写元数据；写入失败仅告警，绝不影响工具结果。
const writeLog = async (
  writer: ToolLogWriter | undefined,
  entry: { ts: number; tool: string; client: string; status: ToolRunStatus },
): Promise<void> => {
  if (!writer) {
    return;
  }
  try {
    await writer.record(entry);
  } catch {
    console.warn("Tool log write failed");
  }
};

// 服务端 before/after hooks：包住注册工具的执行与结果分类。
// 非拒绝异常照常上抛，由既有安全路径转换，这里只补记 error。
export const withToolHooks = async (
  options: WithToolHooksOptions,
): Promise<unknown> => {
  const { name, client, writer, before, handler } = options;
  let outcome: unknown;
  let status: ToolRunStatus;
  try {
    if (before) {
      await before();
    }
    outcome = await handler();
    status = isRecord(outcome) && outcome.ok === true ? "ok" : "error";
  } catch (error) {
    if (error instanceof ToolRejectedError) {
      await writeLog(writer, {
        ts: Date.now(),
        tool: name,
        client,
        status: "rejected",
      });
      return { ok: false, code: error.code, message: error.message };
    }
    await writeLog(writer, {
      ts: Date.now(),
      tool: name,
      client,
      status: "error",
    });
    throw error;
  }
  await writeLog(writer, { ts: Date.now(), tool: name, client, status });
  return outcome;
};
