import { describe, expect, it } from "vitest";

import { boardItemsToSkeletons } from "./boardItemsToSkeletons";

import type { BoardSnapshot } from "../../worker/board-types";

type Item = BoardSnapshot["items"][number];

const geometry = { x: 0, y: 0, width: 320, height: 96 };

describe("boardItemsToSkeletons display text", () => {
  it("uses display text without changing source text", () => {
    const heading: Item = {
      ...geometry,
      id: "title",
      type: "heading",
      text: "original heading",
      displayText: "Perovskite\nInterface Agent",
    };
    const [skeleton] = boardItemsToSkeletons([heading]);

    expect(skeleton).toMatchObject({
      id: "mcp_title",
      type: "text",
      text: "Perovskite\nInterface Agent",
      fontSize: 30,
    });
    expect(heading.text).toBe("original heading");
  });

  it("uses display text for container labels", () => {
    const code: Item = {
      ...geometry,
      id: "example",
      type: "code",
      text: 'print("hello")',
      displayText: 'print("hello")',
    };
    const [skeleton] = boardItemsToSkeletons([code]);

    expect(skeleton).toMatchObject({
      id: "mcp_example",
      type: "rectangle",
      label: { text: 'print("hello")', fontSize: 16 },
    });
  });

  it("falls back to original text for older layout results", () => {
    const text: Item = {
      ...geometry,
      id: "goal",
      type: "text",
      text: "Compatibility fallback",
    };
    const [skeleton] = boardItemsToSkeletons([text]);

    expect(skeleton).toMatchObject({
      type: "text",
      text: "Compatibility fallback",
    });
  });
});

describe("standalone MCP text dimensions", () => {
  it("uses Excalidraw measurements instead of Worker dimensions", async () => {
    const { convertToExcalidrawElements } = await import("@excalidraw/element");
    const { boardItemsToSkeletons, convertBoardItemsToElements } = await import(
      "./boardItemsToSkeletons"
    );

    const item = {
      type: "heading" as const,
      id: "natural-title",
      text: "Perovskite Interface Agent",
      displayText: "Perovskite\nInterface Agent",
      x: 0,
      y: 0,
      width: 1,
      height: 1,
    };

    const [skeleton] = boardItemsToSkeletons([item]);
    expect(skeleton).not.toHaveProperty("width");
    expect(skeleton).not.toHaveProperty("height");

    const [actual] = convertBoardItemsToElements([item]);
    const [reference] = convertToExcalidrawElements(
      [
        {
          id: "reference-natural-title",
          x: 0,
          y: 0,
          type: "text",
          text: item.displayText,
          fontFamily: 1,
          fontSize: 30,
          textAlign: "left",
          verticalAlign: "top",
          strokeColor: "#1e1e1e",
        },
      ],
      { regenerateIds: false },
    );

    expect(actual).toMatchObject({
      type: "text",
      text: "Perovskite\nInterface Agent",
      width: reference.width,
      height: reference.height,
    });
    expect(actual.width).toBeGreaterThan(item.width);
  });
});
