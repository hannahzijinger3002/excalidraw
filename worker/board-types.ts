import { z } from "zod";

export const BOARD_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
export const ITEM_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

export const MAX_BOARD_ITEMS = 200;
export const MAX_UPSERT_ITEMS = 100;
export const MAX_HEADING_LENGTH = 500;
export const MAX_TEXT_LENGTH = 4000;
export const MAX_NOTE_LENGTH = 4000;
export const MAX_BOX_TEXT_LENGTH = 4000;
export const MAX_CODE_LENGTH = 10000;
export const MAX_CODE_LANGUAGE_LENGTH = 40;
export const MAX_LIST_ITEMS = 50;
export const MAX_LIST_ITEM_LENGTH = 500;
export const MAX_ARROW_LABEL_LENGTH = 500;

export const boardIdSchema = z
  .string()
  .regex(
    BOARD_ID_PATTERN,
    "boardId must be 1-64 letters, digits, underscores or hyphens",
  );

export const layoutModeSchema = z.enum(["document", "grid", "flow"]);
export type LayoutMode = z.infer<typeof layoutModeSchema>;
export const DEFAULT_LAYOUT_MODE: LayoutMode = "document";

const itemIdSchema = z
  .string()
  .regex(
    ITEM_ID_PATTERN,
    "item id must be 1-64 letters, digits, underscores or hyphens",
  );

const nonEmptyText = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .refine((value) => value.trim().length > 0, "text must not be blank");

export const headingItemSchema = z.object({
  type: z.literal("heading"),
  id: itemIdSchema,
  text: nonEmptyText(MAX_HEADING_LENGTH),
});

export const textItemSchema = z.object({
  type: z.literal("text"),
  id: itemIdSchema,
  text: nonEmptyText(MAX_TEXT_LENGTH),
});

export const listItemSchema = z.object({
  type: z.literal("list"),
  id: itemIdSchema,
  items: z.array(nonEmptyText(MAX_LIST_ITEM_LENGTH)).min(1).max(MAX_LIST_ITEMS),
});

export const noteItemSchema = z.object({
  type: z.literal("note"),
  id: itemIdSchema,
  text: nonEmptyText(MAX_NOTE_LENGTH),
});

export const boxItemSchema = z.object({
  type: z.literal("box"),
  id: itemIdSchema,
  text: z.string().max(MAX_BOX_TEXT_LENGTH),
});

export const codeItemSchema = z.object({
  type: z.literal("code"),
  id: itemIdSchema,
  text: nonEmptyText(MAX_CODE_LENGTH),
  language: z.string().trim().min(1).max(MAX_CODE_LANGUAGE_LENGTH).optional(),
});

export const arrowItemSchema = z.object({
  type: z.literal("arrow"),
  id: itemIdSchema,
  from: itemIdSchema,
  to: itemIdSchema,
  label: z.string().trim().min(1).max(MAX_ARROW_LABEL_LENGTH).optional(),
});

export const boardItemSchema = z.discriminatedUnion("type", [
  headingItemSchema,
  textItemSchema,
  listItemSchema,
  noteItemSchema,
  boxItemSchema,
  codeItemSchema,
  arrowItemSchema,
]);

export type BoardItem = z.infer<typeof boardItemSchema>;
export type NodeBoardItem = Exclude<BoardItem, { type: "arrow" }>;
export type ArrowBoardItem = Extract<BoardItem, { type: "arrow" }>;

export const boardWriteInputSchema = z.object({
  boardId: boardIdSchema,
  items: z.array(boardItemSchema).min(1).max(MAX_UPSERT_ITEMS),
});
export type BoardWriteInput = z.infer<typeof boardWriteInputSchema>;

export const boardLayoutInputSchema = z.object({
  boardId: boardIdSchema,
  mode: layoutModeSchema.optional(),
});
export type BoardLayoutInput = z.infer<typeof boardLayoutInputSchema>;

export type Point = {
  x: number;
  y: number;
};

export type LayoutBox = {
  x: number;
  y: number;
  width: number;
  height: number;
};

export type LaidOutNodeItem = NodeBoardItem &
  LayoutBox & {
    /** Wrapped display text; the original board item content stays unchanged. */
    displayText?: string;
  };

export type LaidOutArrowItem = ArrowBoardItem &
  LayoutBox & {
    /** Absolute board coordinates, in draw order from `from` to `to`. */
    points: Point[];
  };

export type LaidOutBoardItem = LaidOutNodeItem | LaidOutArrowItem;

export type BoardSnapshot = {
  boardId: string;
  version: number;
  layoutMode: LayoutMode;
  items: LaidOutBoardItem[];
};

export type BoardErrorCode = "VALIDATION_FAILED" | "INVALID_ARROW_REF";

export type BoardResult =
  | { ok: true; board: BoardSnapshot }
  | { ok: false; code: BoardErrorCode; message: string };

export type ValidationResult<T> =
  | { ok: true; value: T }
  | { ok: false; code: BoardErrorCode; message: string };

const formatZodError = (error: z.ZodError): string => {
  const issue = error.issues[0];
  if (!issue) {
    return "Invalid input";
  }
  const path = issue.path.map((part) => String(part)).join(".");
  return path ? `${path}: ${issue.message}` : issue.message;
};

const fail = (message: string): ValidationResult<never> => ({
  ok: false,
  code: "VALIDATION_FAILED",
  message,
});

export const parseBoardId = (input: unknown): ValidationResult<string> => {
  const result = boardIdSchema.safeParse(input);
  return result.success
    ? { ok: true, value: result.data }
    : fail(formatZodError(result.error));
};

export const parseLayoutMode = (
  input: unknown,
): ValidationResult<LayoutMode> => {
  const result = layoutModeSchema.safeParse(input);
  return result.success
    ? { ok: true, value: result.data }
    : fail(formatZodError(result.error));
};

export const parseUpsertItems = (
  input: unknown,
): ValidationResult<BoardItem[]> => {
  const result = z
    .array(boardItemSchema)
    .min(1)
    .max(MAX_UPSERT_ITEMS)
    .superRefine((items, ctx) => {
      const seen = new Set<string>();
      for (const [index, item] of items.entries()) {
        if (seen.has(item.id)) {
          ctx.addIssue({
            code: "custom",
            path: [index, "id"],
            message: `Duplicate item id "${item.id}" in upsert batch`,
          });
        }
        seen.add(item.id);
      }
    })
    .safeParse(input);

  return result.success
    ? { ok: true, value: result.data }
    : fail(formatZodError(result.error));
};

export const validateArrowReferences = (
  items: readonly BoardItem[],
): ValidationResult<true> => {
  const byId = new Map<string, BoardItem>();
  for (const item of items) {
    byId.set(item.id, item);
  }

  for (const item of items) {
    if (item.type !== "arrow") {
      continue;
    }
    for (const endpoint of ["from", "to"] as const) {
      const targetId = item[endpoint];
      const target = byId.get(targetId);
      if (!target) {
        return {
          ok: false,
          code: "INVALID_ARROW_REF",
          message: `Arrow "${item.id}" ${endpoint} references missing item "${targetId}"`,
        };
      }
      if (target.type === "arrow") {
        return {
          ok: false,
          code: "INVALID_ARROW_REF",
          message: `Arrow "${item.id}" ${endpoint} must reference a non-arrow item`,
        };
      }
    }
  }

  return { ok: true, value: true };
};
