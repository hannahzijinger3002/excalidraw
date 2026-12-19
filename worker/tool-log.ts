import { DurableObject } from "cloudflare:workers";
import { z } from "zod";

export type ToolRunStatus = "ok" | "error" | "rejected";

// 逻辑字段只有这四个；Durable Object 的自增 id 仅为内部主键。
export interface ToolRunRecord {
  ts: number;
  tool: string;
  client: string;
  status: ToolRunStatus;
}

export interface ToolLogWriter {
  record: (entry: ToolRunRecord) => Promise<void> | void;
}

export interface ToolLogEnv {
  TOOL_LOG_STORE?: DurableObjectNamespace<ToolLogStore>;
}

export const TOOL_LOG_SINGLETON_NAME = "tool-log";

const RETENTION_MS = 14 * 24 * 60 * 60 * 1000;
export const MAX_RUNS_RECENT_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const RUNS_RECENT_DEFAULT_LIMIT = 1000;
const RUNS_RECENT_MAX_LIMIT = 5000;

const TOOL_RUN_STATUSES: readonly ToolRunStatus[] = ["ok", "error", "rejected"];

const isToolRunStatus = (value: unknown): value is ToolRunStatus =>
  typeof value === "string" &&
  (TOOL_RUN_STATUSES as readonly string[]).includes(value);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const getToolLogStore = (
  namespace: DurableObjectNamespace<ToolLogStore>,
): DurableObjectStub<ToolLogStore> =>
  namespace.get(namespace.idFromName(TOOL_LOG_SINGLETON_NAME));

export interface RecentToolRun {
  ts: string;
  tool: string;
  client: string;
  status: ToolRunStatus;
}

type RunRow = {
  id: number;
  ts: number;
  tool: string;
  client: string;
  status: string;
};

export class ToolLogStore extends DurableObject<ToolLogEnv> {
  constructor(ctx: DurableObjectState, env: ToolLogEnv) {
    super(ctx, env);
    this.ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS runs (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          ts INTEGER NOT NULL,
          tool TEXT NOT NULL,
          client TEXT NOT NULL,
          status TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_runs_ts ON runs(ts);
      `);
    });
  }

  async record(entry: ToolRunRecord): Promise<void> {
    if (
      !Number.isFinite(entry.ts) ||
      typeof entry.tool !== "string" ||
      entry.tool.length === 0 ||
      entry.tool.length > 64 ||
      typeof entry.client !== "string" ||
      entry.client.length === 0 ||
      entry.client.length > 32 ||
      !isToolRunStatus(entry.status)
    ) {
      throw new Error("Invalid tool run record");
    }
    const cutoff = Date.now() - RETENTION_MS;
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec(
        "INSERT INTO runs (ts, tool, client, status) VALUES (?, ?, ?, ?)",
        entry.ts,
        entry.tool,
        entry.client,
        entry.status,
      );
      this.ctx.storage.sql.exec("DELETE FROM runs WHERE ts < ?", cutoff);
    });
  }

  async recent(
    sinceTs: number,
    limit: number,
  ): Promise<{ runs: RecentToolRun[]; truncated: boolean }> {
    // 取 limit+1 行用于截断探测；固定顺序返回。
    const rows = this.ctx.storage.sql
      .exec<RunRow>(
        "SELECT id, ts, tool, client, status FROM runs " +
          "WHERE ts >= ? ORDER BY ts ASC, id ASC LIMIT ?",
        sinceTs,
        limit + 1,
      )
      .toArray();
    const truncated = rows.length > limit;
    const runs: RecentToolRun[] = [];
    for (const row of rows.slice(0, limit)) {
      if (!isToolRunStatus(row.status)) {
        continue;
      }
      runs.push({
        ts: new Date(row.ts).toISOString(),
        tool: row.tool,
        client: row.client,
        status: row.status,
      });
    }
    return { runs, truncated };
  }
}

const formatZodError = (error: z.ZodError): string => {
  const issue = error.issues[0];
  if (!issue) {
    return "Invalid input";
  }
  const path = issue.path.map((part) => String(part)).join(".");
  return path ? `${path}: ${issue.message}` : issue.message;
};

export const runsRecentInputSchema = z
  .object({
    since: z.string().min(1, "since must not be empty"),
    limit: z
      .number()
      .int("limit must be an integer")
      .min(1, "limit must be at least 1")
      .max(
        RUNS_RECENT_MAX_LIMIT,
        `limit must not exceed ${RUNS_RECENT_MAX_LIMIT}`,
      )
      .default(RUNS_RECENT_DEFAULT_LIMIT),
  })
  .strict();

export type RunsRecentResult =
  | {
      ok: true;
      runs: RecentToolRun[];
      truncated: boolean;
      generatedAt: string;
    }
  | { ok: false; code: "VALIDATION_FAILED"; message: string };

export const queryRunsRecent = async (
  namespace: DurableObjectNamespace<ToolLogStore>,
  input: unknown,
): Promise<RunsRecentResult> => {
  const parsed = runsRecentInputSchema.safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      code: "VALIDATION_FAILED",
      message: formatZodError(parsed.error),
    };
  }
  const sinceMs = Date.parse(parsed.data.since);
  if (!Number.isFinite(sinceMs)) {
    return {
      ok: false,
      code: "VALIDATION_FAILED",
      message: "since must be an ISO 8601 timestamp",
    };
  }
  const now = Date.now();
  if (sinceMs < now - MAX_RUNS_RECENT_AGE_MS) {
    return {
      ok: false,
      code: "VALIDATION_FAILED",
      message: "since must be within the last 7 days",
    };
  }
  const { runs: storedRuns, truncated } = await getToolLogStore(
    namespace,
  ).recent(sinceMs, parsed.data.limit);
  // 查询边界再次白名单：逐字段校验并重新拼装，不信任存储层返回值。
  const runs: RecentToolRun[] = [];
  for (const run of storedRuns) {
    if (!isRecord(run)) {
      continue;
    }
    const { ts, tool, client, status } = run;
    if (
      typeof ts !== "string" ||
      typeof tool !== "string" ||
      typeof client !== "string" ||
      !isToolRunStatus(status)
    ) {
      continue;
    }
    runs.push({ ts, tool, client, status });
  }
  return {
    ok: true,
    runs,
    truncated,
    generatedAt: new Date(now).toISOString(),
  };
};
