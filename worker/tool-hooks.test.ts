import { describe, expect, it, vi } from "vitest";

import {
  ToolRejectedError,
  normalizeMcpClient,
  withToolHooks,
} from "./tool-hooks";
import {
  MAX_RUNS_RECENT_AGE_MS,
  queryRunsRecent,
  ToolLogStore,
} from "./tool-log";

import type { ToolLogWriter } from "./tool-log";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

describe("normalizeMcpClient", () => {
  it.each(["chat", "claude-code", "codex", "kimi", "github-actions"])(
    "白名单客户端 %s 原样保留",
    (client) => {
      expect(normalizeMcpClient(client)).toBe(client);
    },
  );

  it.each([[null], ["emacs"], ["Chat"], [""], ["direct "], [" chat"]])(
    "缺失或未知值 %s 归为 direct",
    (value) => {
      expect(normalizeMcpClient(value as string | null)).toBe("direct");
    },
  );
});

describe("withToolHooks", () => {
  const makeWriter = () => {
    const records: Array<Record<string, unknown>> = [];
    const writer: ToolLogWriter = {
      record: (entry) => {
        records.push({ ...(entry as Record<string, unknown>) });
      },
    };
    return { records, writer };
  };

  it("成功结果记 ok，日志恰好 ts/tool/client/status 四字段", async () => {
    const { records, writer } = makeWriter();
    const outcome = await withToolHooks({
      name: "board_read",
      client: "chat",
      writer,
      handler: async () => ({ ok: true }),
    });
    expect(outcome).toEqual({ ok: true });
    expect(records).toHaveLength(1);
    expect(Object.keys(records[0] ?? {}).sort()).toEqual([
      "client",
      "status",
      "tool",
      "ts",
    ]);
    expect(records[0]).toMatchObject({
      tool: "board_read",
      client: "chat",
      status: "ok",
    });
  });

  it("ok:false 结果记 error", async () => {
    const { records, writer } = makeWriter();
    await withToolHooks({
      name: "code_write",
      client: "direct",
      writer,
      handler: async () => ({ ok: false, code: "CODE_WRITE_FAILED" }),
    });
    expect(records[0]?.status).toBe("error");
  });

  it("ToolRejectedError 转为固定安全结果并记 rejected", async () => {
    const { records, writer } = makeWriter();
    const outcome = await withToolHooks({
      name: "code_run",
      client: "chat",
      writer,
      handler: async () => {
        throw new ToolRejectedError(
          "CPU_BUSY",
          "Sandbox CPU is busy; retry shortly",
        );
      },
    });
    expect(outcome).toEqual({
      ok: false,
      code: "CPU_BUSY",
      message: "Sandbox CPU is busy; retry shortly",
    });
    expect(records[0]).toMatchObject({ tool: "code_run", status: "rejected" });
  });

  it("非拒绝异常记 error 后原样上抛", async () => {
    const { records, writer } = makeWriter();
    const boom = new Error("boom");
    await expect(
      withToolHooks({
        name: "board_write",
        client: "direct",
        writer,
        handler: async () => {
          throw boom;
        },
      }),
    ).rejects.toBe(boom);
    expect(records[0]?.status).toBe("error");
  });

  it("before-hook 先于 handler 执行且可拒绝", async () => {
    const { records, writer } = makeWriter();
    const order: string[] = [];
    const outcome = await withToolHooks({
      name: "code_run",
      client: "direct",
      writer,
      before: async () => {
        order.push("before");
        throw new ToolRejectedError("CPU_BUSY", "busy");
      },
      handler: async () => {
        order.push("handler");
        return { ok: true };
      },
    });
    expect(order).toEqual(["before"]);
    expect(isRecord(outcome) && outcome.ok).toBe(false);
    expect(records[0]?.status).toBe("rejected");
  });

  it("日志写入失败仅告警，不影响工具结果", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const writer: ToolLogWriter = {
      record: () => {
        throw new Error("storage down");
      },
    };
    const outcome = await withToolHooks({
      name: "board_read",
      client: "direct",
      writer,
      handler: async () => ({ ok: true }),
    });
    expect(outcome).toEqual({ ok: true });
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it("无 writer 时静默跳过日志", async () => {
    const outcome = await withToolHooks({
      name: "board_read",
      client: "direct",
      handler: async () => ({ ok: true }),
    });
    expect(outcome).toEqual({ ok: true });
  });
});

// 假 storage 真实实现 SELECT 的 WHERE/ORDER BY/LIMIT 语义，
// 使顺序与截断断言与 SQLite 行为一致。
const makeStore = (rows: Array<Record<string, unknown>>) => {
  const statements: Array<{ sql: string; params: unknown[] }> = [];
  const table = rows.map((row) => ({ ...row }));
  const ctx = {
    storage: {
      sql: {
        exec: (sql: string, ...params: unknown[]) => {
          statements.push({ sql, params });
          if (sql.includes("SELECT id, ts, tool, client, status FROM runs")) {
            const sinceTs = Number(params[0]);
            const limit = Number(params[1]);
            const selected = table
              .filter((row) => Number(row.ts) >= sinceTs)
              .sort(
                (a, b) =>
                  Number(a.ts) - Number(b.ts) || Number(a.id) - Number(b.id),
              )
              .slice(0, limit);
            return { toArray: () => selected };
          }
          return { toArray: () => [] };
        },
      },
      transactionSync: (fn: () => void) => fn(),
    },
    blockConcurrencyWhile: (fn: () => Promise<unknown>) => fn(),
  };
  const store = new ToolLogStore(ctx as never, {} as never);
  // 构造期的 CREATE TABLE 语句不属于被测行为，清空后逐条断言 INSERT/DELETE。
  statements.length = 0;
  return { store, statements };
};

describe("ToolLogStore", () => {
  it("record 校验字段并执行 INSERT 与留存清理", async () => {
    const { store, statements } = makeStore([]);
    await store.record({
      ts: 1_800_000_000_000,
      tool: "code_run",
      client: "chat",
      status: "ok",
    });
    expect(statements[0]?.sql).toContain("INSERT INTO runs");
    expect(statements[0]?.params).toHaveLength(4);
    expect(statements[1]?.sql).toContain("DELETE FROM runs WHERE ts <");
    await expect(
      store.record({
        ts: Number.NaN,
        tool: "code_run",
        client: "chat",
        status: "ok",
      }),
    ).rejects.toThrow();
  });

  it("recent 按 ts,id 排序、白名单剥除多余字段、非法 status 丢弃、截断探测", async () => {
    const rows = [
      {
        id: 2,
        ts: 1_800_000_002_000,
        tool: "code_run",
        client: "chat",
        status: "ok",
        command: "rm -rf /",
        url: "https://preview.example/x",
      },
      {
        id: 1,
        ts: 1_800_000_001_000,
        tool: "board_read",
        client: "direct",
        status: "ok",
      },
      {
        id: 3,
        ts: 1_800_000_003_000,
        tool: "code_run",
        client: "chat",
        status: "bogus",
      },
    ];
    const { store } = makeStore(rows);
    const { runs, truncated } = await store.recent(0, 2);
    expect(truncated).toBe(true);
    expect(runs.map((run) => run.tool)).toEqual(["board_read", "code_run"]);
    for (const run of runs) {
      expect(Object.keys(run).sort()).toEqual([
        "client",
        "status",
        "tool",
        "ts",
      ]);
      expect(typeof run.ts).toBe("string");
    }
    const raw = JSON.stringify(runs);
    expect(raw).not.toContain("rm -rf");
    expect(raw).not.toContain("preview.example");
  });
});

describe("queryRunsRecent", () => {
  const makeNamespace = (recentResult: unknown) => ({
    idFromName: () => ({}),
    get: () => ({
      recent: async () => recentResult,
    }),
  });

  it("合法输入返回 runs/truncated/generatedAt", async () => {
    const namespace = makeNamespace({ runs: [], truncated: false });
    const result = await queryRunsRecent(namespace as never, {
      since: new Date().toISOString(),
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.truncated).toBe(false);
      expect(result.generatedAt).toBeDefined();
    }
  });

  it("存储层注入多余字段时在查询边界剥除", async () => {
    const namespace = makeNamespace({
      runs: [
        {
          ts: "2026-12-18T01:00:00.000Z",
          tool: "code_run",
          client: "chat",
          status: "ok",
          command: "rm -rf /",
          url: "https://preview.example/x",
        },
      ],
      truncated: false,
    });
    const result = await queryRunsRecent(namespace as never, {
      since: new Date().toISOString(),
      limit: 1000,
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.runs).toHaveLength(1);
      expect(Object.keys(result.runs[0] ?? {}).sort()).toEqual([
        "client",
        "status",
        "tool",
        "ts",
      ]);
      const raw = JSON.stringify(result.runs);
      expect(raw).not.toContain("rm -rf");
      expect(raw).not.toContain("preview.example");
    }
  });

  it("存储层注入非法 status 的行被丢弃", async () => {
    const namespace = makeNamespace({
      runs: [
        {
          ts: "2026-12-18T01:00:00.000Z",
          tool: "code_run",
          client: "chat",
          status: "bogus",
        },
      ],
      truncated: false,
    });
    const result = await queryRunsRecent(namespace as never, {
      since: new Date().toISOString(),
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.runs).toHaveLength(0);
    }
  });

  it.each([
    ["since 非 ISO", { since: "not-a-date" }],
    [
      "since 超 7 天",
      {
        since: new Date(
          Date.now() - MAX_RUNS_RECENT_AGE_MS - 60_000,
        ).toISOString(),
      },
    ],
    ["limit 超上限", { since: new Date().toISOString(), limit: 5001 }],
    ["未知字段", { since: new Date().toISOString(), extra: 1 }],
  ])("拒绝%s", async (_label, input) => {
    const result = await queryRunsRecent(makeNamespace({}) as never, input);
    expect(result.ok).toBe(false);
  });
});
