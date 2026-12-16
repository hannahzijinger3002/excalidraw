import { describe, expect, it } from "vitest";

import { layoutBoardItems } from "./board-layout";

import type { SequencedBoardItem } from "./board-layout";

const entries: readonly SequencedBoardItem[] = [
  {
    seq: 1,
    item: {
      id: "title",
      type: "heading",
      text: "Perovskite Interface Agent",
    },
  },
  {
    seq: 2,
    item: {
      id: "goal",
      type: "text",
      text: "Automated screening for interface materials",
    },
  },
  {
    seq: 3,
    item: {
      id: "steps",
      type: "list",
      items: ["Collect candidates", "Check stability", "Rank interfaces"],
    },
  },
  {
    seq: 4,
    item: {
      id: "note",
      type: "note",
      text: "Written by Kimi through MCP",
    },
  },
  {
    seq: 5,
    item: {
      id: "example",
      type: "code",
      text: 'print("hello")',
    },
  },
];

describe("layoutBoardItems display text", () => {
  it("preserves source content and provides wrapped display text", () => {
    const result = layoutBoardItems(entries, "grid");
    if (!result.ok) {
      throw new Error(result.message);
    }

    const byId = new Map(result.items.map((item) => [item.id, item] as const));

    expect(byId.get("title")?.text).toBe("Perovskite Interface Agent");
    expect(JSON.stringify(byId.get("title")?.displayText)).toBe(
      JSON.stringify("Perovskite\nInterface Agent"),
    );
    expect(byId.get("goal")).toMatchObject({
      text: "Automated screening for interface materials",
      displayText: "Automated screening for\ninterface materials",
    });
    expect(byId.get("steps")).toMatchObject({
      items: ["Collect candidates", "Check stability", "Rank interfaces"],
    });
    expect(byId.get("note")).toMatchObject({
      text: "Written by Kimi through MCP",
      displayText: "Written by Kimi through\nMCP",
    });
    expect(byId.get("example")).toMatchObject({
      text: 'print("hello")',
      displayText: 'print("hello")',
    });
  });
});
