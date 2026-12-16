import {
  convertToExcalidrawElements,
  type ExcalidrawElementSkeleton,
} from "@excalidraw/element";
import { pointFrom } from "@excalidraw/math";

import type { BoardSnapshot } from "../../worker/board-types";

export const MCP_ELEMENT_ID_PREFIX = "mcp_";

type PositionedBoardItem = BoardSnapshot["items"][number];
type ContentBoardItem = Exclude<PositionedBoardItem, { type: "arrow" }>;

export const toMcpElementId = (itemId: string): string =>
  `${MCP_ELEMENT_ID_PREFIX}${itemId}`;

const getContentText = (item: ContentBoardItem): string => {
  if (typeof item.displayText === "string") {
    return item.displayText;
  }

  if (item.type === "list") {
    return item.items.map((entry) => `• ${entry}`).join("\n");
  }

  if ("text" in item && typeof item.text === "string") {
    return item.text;
  }

  if ("code" in item && typeof item.code === "string") {
    return item.code;
  }

  throw new Error(`MCP item "${item.id}" has no displayable text`);
};

export const boardItemsToSkeletons = (
  items: readonly PositionedBoardItem[],
): ExcalidrawElementSkeleton[] =>
  items.map((item): ExcalidrawElementSkeleton => {
    const base = {
      id: toMcpElementId(item.id),
      x: item.x,
      y: item.y,
      width: item.width,
      height: item.height,
    };

    if (item.type === "arrow") {
      return {
        ...base,
        type: "arrow",
        points: item.points.map((point) =>
          pointFrom(point.x - item.x, point.y - item.y),
        ),
        strokeColor: "#1e1e1e",
        strokeWidth: 2,
        roughness: 0,
        startArrowhead: null,
        endArrowhead: "arrow",
      };
    }

    if (item.type === "heading" || item.type === "text") {
      return {
        id: base.id,
        x: base.x,
        y: base.y,
        type: "text",
        text: getContentText(item),
        fontFamily: 1,
        fontSize: item.type === "heading" ? 30 : 16,
        textAlign: "left",
        verticalAlign: "top",
        strokeColor: "#1e1e1e",
      };
    }

    if (item.type === "box") {
      return {
        ...base,
        type: "rectangle",
        strokeColor: "#1e1e1e",
        backgroundColor: "#ffffff",
        strokeWidth: 2,
        roughness: 0,
        label: {
          text: getContentText(item),
          fontFamily: 1,
          fontSize: 18,
          textAlign: "center",
        },
      };
    }

    if (item.type === "note") {
      return {
        ...base,
        type: "rectangle",
        strokeColor: "#1e1e1e",
        backgroundColor: "#fff3bf",
        strokeWidth: 1,
        roughness: 0,
        label: {
          text: getContentText(item),
          fontFamily: 1,
          fontSize: 18,
          textAlign: "left",
        },
      };
    }

    if (item.type === "code") {
      return {
        ...base,
        type: "rectangle",
        strokeColor: "#1e1e1e",
        backgroundColor: "#f1f3f5",
        strokeWidth: 1,
        roughness: 0,
        label: {
          text: getContentText(item),
          fontFamily: 3,
          fontSize: 16,
          textAlign: "left",
        },
      };
    }

    return {
      ...base,
      type: "rectangle",
      strokeColor: "#1e1e1e",
      backgroundColor: "transparent",
      strokeWidth: 1,
      roughness: 0,
      label: {
        text: getContentText(item),
        fontFamily: 1,
        fontSize: 18,
        textAlign: "left",
      },
    };
  });

export const convertBoardItemsToElements = (
  items: readonly PositionedBoardItem[],
) => {
  const elements = convertToExcalidrawElements(boardItemsToSkeletons(items), {
    regenerateIds: false,
  });

  return elements.map((element) => {
    if (
      element.type === "text" &&
      element.containerId?.startsWith(MCP_ELEMENT_ID_PREFIX)
    ) {
      return {
        ...element,
        id: `${element.containerId}_label`,
      };
    }

    if (
      element.id.startsWith(MCP_ELEMENT_ID_PREFIX) &&
      "boundElements" in element &&
      element.boundElements
    ) {
      return {
        ...element,
        boundElements: element.boundElements.map((boundElement) =>
          boundElement.type === "text"
            ? {
                ...boundElement,
                id: `${element.id}_label`,
              }
            : boundElement,
        ),
      };
    }

    return element;
  });
};
