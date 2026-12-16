import { DurableObject } from "cloudflare:workers";

import { layoutBoardItems } from "./board-layout";
import {
  DEFAULT_LAYOUT_MODE,
  MAX_BOARD_ITEMS,
  boardItemSchema,
  layoutModeSchema,
  parseBoardId,
  parseLayoutMode,
  parseUpsertItems,
  validateArrowReferences,
} from "./board-types";

import type { SequencedBoardItem } from "./board-layout";
import type {
  BoardItem,
  BoardResult,
  BoardSnapshot,
  LayoutMode,
} from "./board-types";

export interface Env {
  BOARD_STORE: DurableObjectNamespace<BoardStore>;
}

type ItemRow = {
  id: string;
  type: string;
  seq: number;
  data: string;
  updated_at: number;
};

type MetaRow = {
  key: string;
  value: string;
};

export class BoardStore extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS meta (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS items (
          id TEXT PRIMARY KEY,
          type TEXT NOT NULL,
          seq INTEGER NOT NULL,
          data TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_items_seq ON items(seq);
      `);
      this.ctx.storage.sql.exec(
        "INSERT OR IGNORE INTO meta (key, value) VALUES ('version', '0'), ('layout_mode', ?), ('updated_at', ?)",
        DEFAULT_LAYOUT_MODE,
        Date.now(),
      );
    });
  }

  async read(boardId: unknown): Promise<BoardResult> {
    const validId = this.validateBoardId(boardId);
    if (typeof validId !== "string") {
      return validId;
    }
    return this.buildSnapshot(validId);
  }

  async write(boardId: unknown, items: unknown): Promise<BoardResult> {
    const validId = this.validateBoardId(boardId);
    if (typeof validId !== "string") {
      return validId;
    }

    const parsedItems = parseUpsertItems(items);
    if (!parsedItems.ok) {
      return {
        ok: false,
        code: parsedItems.code,
        message: parsedItems.message,
      };
    }

    const existingRows = this.selectItems();
    const existingById = new Map<string, ItemRow>();
    const finalEntries: SequencedBoardItem[] = [];
    let maxSeq = 0;

    for (const row of existingRows) {
      const parsed = boardItemSchema.safeParse(this.parseRowData(row));
      if (!parsed.success) {
        return {
          ok: false,
          code: "VALIDATION_FAILED",
          message: `Stored item "${row.id}" failed validation`,
        };
      }
      maxSeq = Math.max(maxSeq, row.seq);
      existingById.set(row.id, row);
      finalEntries.push({ item: parsed.data, seq: row.seq });
    }

    const upserts: Array<{ item: BoardItem; seq: number; isNew: boolean }> = [];
    for (const item of parsedItems.value) {
      const existing = existingById.get(item.id);
      const seq = existing ? existing.seq : ++maxSeq;
      upserts.push({ item, seq, isNew: !existing });

      const existingIndex = finalEntries.findIndex(
        (entry) => entry.item.id === item.id,
      );
      if (existingIndex >= 0) {
        finalEntries[existingIndex] = { item, seq };
      } else {
        finalEntries.push({ item, seq });
      }
    }

    if (finalEntries.length > MAX_BOARD_ITEMS) {
      return {
        ok: false,
        code: "VALIDATION_FAILED",
        message: `Board cannot exceed ${MAX_BOARD_ITEMS} items`,
      };
    }

    const refs = validateArrowReferences(
      finalEntries.map((entry) => entry.item),
    );
    if (!refs.ok) {
      return { ok: false, code: refs.code, message: refs.message };
    }

    const { version, layoutMode } = this.readMeta();
    const laidOut = layoutBoardItems(finalEntries, layoutMode);
    if (!laidOut.ok) {
      return { ok: false, code: laidOut.code, message: laidOut.message };
    }

    const nextVersion = version + 1;
    const now = Date.now();

    try {
      this.ctx.storage.transactionSync(() => {
        for (const { item, seq, isNew } of upserts) {
          const data = JSON.stringify(item);
          if (isNew) {
            this.ctx.storage.sql.exec(
              "INSERT INTO items (id, type, seq, data, updated_at) VALUES (?, ?, ?, ?, ?)",
              item.id,
              item.type,
              seq,
              data,
              now,
            );
          } else {
            this.ctx.storage.sql.exec(
              "UPDATE items SET type = ?, data = ?, updated_at = ? WHERE id = ?",
              item.type,
              data,
              now,
              item.id,
            );
          }
        }
        this.ctx.storage.sql.exec(
          "UPDATE meta SET value = ? WHERE key = 'version'",
          String(nextVersion),
        );
        this.ctx.storage.sql.exec(
          "UPDATE meta SET value = ? WHERE key = 'updated_at'",
          String(now),
        );
      });
    } catch {
      return {
        ok: false,
        code: "VALIDATION_FAILED",
        message: "Failed to persist board items",
      };
    }

    return this.buildSnapshot(validId);
  }

  async layout(boardId: unknown, layoutMode: unknown): Promise<BoardResult> {
    const validId = this.validateBoardId(boardId);
    if (typeof validId !== "string") {
      return validId;
    }

    const parsedMode = parseLayoutMode(layoutMode);
    if (!parsedMode.ok) {
      return {
        ok: false,
        code: parsedMode.code,
        message: parsedMode.message,
      };
    }

    const nextMode = parsedMode.value;
    const { version, layoutMode: currentMode } = this.readMeta();
    if (nextMode === currentMode) {
      return this.buildSnapshot(validId);
    }

    const rows = this.selectItems();
    const entries: SequencedBoardItem[] = [];
    for (const row of rows) {
      const parsed = boardItemSchema.safeParse(this.parseRowData(row));
      if (!parsed.success) {
        return {
          ok: false,
          code: "VALIDATION_FAILED",
          message: `Stored item "${row.id}" failed validation`,
        };
      }
      entries.push({ item: parsed.data, seq: row.seq });
    }

    const laidOut = layoutBoardItems(entries, nextMode);
    if (!laidOut.ok) {
      return { ok: false, code: laidOut.code, message: laidOut.message };
    }

    const now = Date.now();
    try {
      this.ctx.storage.transactionSync(() => {
        this.ctx.storage.sql.exec(
          "UPDATE meta SET value = ? WHERE key = 'layout_mode'",
          nextMode,
        );
        this.ctx.storage.sql.exec(
          "UPDATE meta SET value = ? WHERE key = 'version'",
          String(version + 1),
        );
        this.ctx.storage.sql.exec(
          "UPDATE meta SET value = ? WHERE key = 'updated_at'",
          String(now),
        );
      });
    } catch {
      return {
        ok: false,
        code: "VALIDATION_FAILED",
        message: "Failed to persist board layout",
      };
    }

    return this.buildSnapshot(validId);
  }

  private validateBoardId(boardId: unknown): string | BoardResult {
    const parsed = parseBoardId(boardId);
    if (!parsed.ok) {
      return { ok: false, code: parsed.code, message: parsed.message };
    }
    if (this.ctx.id.name !== undefined && this.ctx.id.name !== parsed.value) {
      return {
        ok: false,
        code: "VALIDATION_FAILED",
        message: "boardId does not match the Durable Object name",
      };
    }
    return parsed.value;
  }

  private parseRowData(row: ItemRow): unknown {
    return JSON.parse(row.data);
  }

  private selectItems(): ItemRow[] {
    return this.ctx.storage.sql
      .exec<ItemRow>(
        "SELECT id, type, seq, data, updated_at FROM items ORDER BY seq ASC, id ASC",
      )
      .toArray();
  }

  private readMeta(): { version: number; layoutMode: LayoutMode } {
    const rows = this.ctx.storage.sql
      .exec<MetaRow>(
        "SELECT key, value FROM meta WHERE key IN ('version', 'layout_mode')",
      )
      .toArray();
    const map = new Map(rows.map((row) => [row.key, row.value]));
    const version = Number.parseInt(map.get("version") ?? "0", 10);
    const modeResult = layoutModeSchema.safeParse(map.get("layout_mode"));
    return {
      version: Number.isFinite(version) && version >= 0 ? version : 0,
      layoutMode: modeResult.success ? modeResult.data : DEFAULT_LAYOUT_MODE,
    };
  }

  private buildSnapshot(boardId: string): BoardResult {
    const { version, layoutMode } = this.readMeta();
    const rows = this.selectItems();
    const entries: SequencedBoardItem[] = [];

    for (const row of rows) {
      const parsed = boardItemSchema.safeParse(this.parseRowData(row));
      if (!parsed.success) {
        return {
          ok: false,
          code: "VALIDATION_FAILED",
          message: `Stored item "${row.id}" failed validation`,
        };
      }
      entries.push({ item: parsed.data, seq: row.seq });
    }

    const laidOut = layoutBoardItems(entries, layoutMode);
    if (!laidOut.ok) {
      return { ok: false, code: laidOut.code, message: laidOut.message };
    }

    const board: BoardSnapshot = {
      boardId,
      version,
      layoutMode,
      items: laidOut.items,
    };
    return { ok: true, board };
  }
}
