import { validateArrowReferences } from "./board-types";

import type {
  ArrowBoardItem,
  BoardErrorCode,
  BoardItem,
  LaidOutArrowItem,
  LaidOutBoardItem,
  LayoutMode,
  NodeBoardItem,
  Point,
} from "./board-types";

const SAFETY_FACTOR = 1.08;
const LINE_HEIGHT_RATIO = 1.25;

const DOCUMENT_MAX_TEXT_WIDTH = 480;
const DOCUMENT_MAX_BOX_WIDTH = 528;
const DOCUMENT_GAP_Y = 32;
const DOCUMENT_HEADING_GAP_Y = 48;

const GRID_MAX_COLUMNS = 4;
const GRID_MIN_COLUMNS = 2;
const GRID_CELL_WIDTH = 320;
const GRID_PAD_X = 24;
const GRID_MAX_TEXT_WIDTH = GRID_CELL_WIDTH - GRID_PAD_X * 2;
const GRID_GAP_X = 48;
const GRID_GAP_Y = 40;

const FLOW_MIN_NODE_WIDTH = 240;
const FLOW_MAX_TEXT_WIDTH = 352;
const FLOW_MAX_NODE_WIDTH = 400;
const FLOW_GAP_X = 64;
const FLOW_LAYER_GAP_Y = 80;
const FLOW_TRAILING_GAP_Y = 100;
const FLOW_UNCONNECTED_PER_ROW = 4;

const CHANNEL_OFFSET_X = 48;
const CHANNEL_LANE_WIDTH = 16;

export type SequencedBoardItem = {
  item: BoardItem;
  seq: number;
};

export type BoardLayoutResult =
  | { ok: true; items: LaidOutBoardItem[] }
  | { ok: false; code: BoardErrorCode; message: string };

type MeasuredNode = {
  item: NodeBoardItem;
  seq: number;
  x: number;
  y: number;
  width: number;
  height: number;
  displayText: string;
};

type GridPosition = {
  row: number;
  col: number;
};

const isFullWidth = (codePoint: number): boolean =>
  (codePoint >= 0x1100 && codePoint <= 0x115f) ||
  (codePoint >= 0x2e80 && codePoint <= 0xa4cf) ||
  (codePoint >= 0xac00 && codePoint <= 0xd7a3) ||
  (codePoint >= 0xf900 && codePoint <= 0xfaff) ||
  (codePoint >= 0xfe30 && codePoint <= 0xfe6f) ||
  (codePoint >= 0xff00 && codePoint <= 0xff60) ||
  (codePoint >= 0xffe0 && codePoint <= 0xffe6);

const isEmoji = (codePoint: number): boolean =>
  (codePoint >= 0x1f300 && codePoint <= 0x1faff) ||
  (codePoint >= 0x2600 && codePoint <= 0x27bf) ||
  codePoint === 0xfe0f;

const charWidth = (
  char: string,
  fontSize: number,
  monospace: boolean,
): number => {
  if (monospace) {
    return fontSize * 0.64 * SAFETY_FACTOR;
  }
  if (char === "\t") {
    return fontSize * 1.4 * SAFETY_FACTOR;
  }
  const codePoint = char.codePointAt(0) ?? 0;
  if (isEmoji(codePoint)) {
    return fontSize * 1.2 * SAFETY_FACTOR;
  }
  if (isFullWidth(codePoint)) {
    return fontSize * 1.05 * SAFETY_FACTOR;
  }
  if (char === " ") {
    return fontSize * 0.35 * SAFETY_FACTOR;
  }
  if (/[iIlI.,:;|!'"`()[\]{}]/.test(char)) {
    return fontSize * 0.36 * SAFETY_FACTOR;
  }
  if (/[mwMW@#%&]/.test(char)) {
    return fontSize * 0.85 * SAFETY_FACTOR;
  }
  if (codePoint < 128) {
    return fontSize * 0.58 * SAFETY_FACTOR;
  }
  return fontSize * 0.7 * SAFETY_FACTOR;
};

const measureTextWidth = (
  text: string,
  fontSize: number,
  monospace: boolean,
): number => {
  let width = 0;
  for (const char of text) {
    width += charWidth(char, fontSize, monospace);
  }
  return width;
};

const wrapLine = (
  chars: string[],
  maxWidth: number,
  fontSize: number,
  monospace: boolean,
): string[] => {
  if (chars.length === 0) {
    return [""];
  }

  const lines: string[] = [];
  let start = 0;

  while (start < chars.length) {
    let width = 0;
    let end = start;
    let breakAt = -1;

    while (end < chars.length) {
      const char = chars[end];
      const codePoint = char.codePointAt(0) ?? 0;
      const w = charWidth(char, fontSize, monospace);
      if (width + w > maxWidth && end > start) {
        break;
      }
      width += w;
      if (char === " " || char === "-" || isFullWidth(codePoint)) {
        breakAt = end;
      }
      end++;
      if (width >= maxWidth) {
        break;
      }
    }

    if (end >= chars.length) {
      lines.push(chars.slice(start).join(""));
      break;
    }

    const cut = breakAt >= start ? breakAt + 1 : end;
    lines.push(chars.slice(start, cut).join("").trimEnd());
    start = cut;
    while (start < chars.length && chars[start] === " ") {
      start++;
    }
  }

  return lines.length > 0 ? lines : [""];
};

const wrapText = (
  text: string,
  maxWidth: number,
  fontSize: number,
  monospace: boolean,
): string[] =>
  text
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .flatMap((paragraph) =>
      wrapLine(Array.from(paragraph), maxWidth, fontSize, monospace),
    );

const listToText = (items: readonly string[]): string =>
  items.map((entry) => `• ${entry}`).join("\n");

const measureNode = (
  entry: SequencedBoardItem,
  maxTextWidth: number,
  minWidth: number,
  maxBoxWidth: number,
): Omit<MeasuredNode, "x" | "y"> => {
  const { item, seq } = entry;
  let fontSize = 16;
  let monospace = false;
  let padX = 4;
  let padY = 4;
  let extraTop = 0;
  let minHeight = 32;
  let resolvedMinWidth = minWidth;
  let text = "";

  switch (item.type) {
    case "heading":
      fontSize = 30;
      padX = 8;
      padY = 8;
      minHeight = 44;
      text = item.text;
      break;
    case "text":
      text = item.text;
      break;
    case "list":
      fontSize = 18;
      text = listToText(item.items);
      break;
    case "note":
      fontSize = 18;
      padX = 24;
      padY = 16;
      resolvedMinWidth = Math.max(minWidth, 200);
      minHeight = 96;
      text = item.text;
      break;
    case "box":
      fontSize = 18;
      padX = 24;
      padY = 16;
      resolvedMinWidth = Math.max(minWidth, 160);
      minHeight = 64;
      text = item.text;
      break;
    case "code":
      fontSize = 16;
      monospace = true;
      padX = 24;
      padY = 16;
      extraTop = item.language ? 12 : 0;
      resolvedMinWidth = Math.max(minWidth, 240);
      minHeight = 64;
      text = item.text;
      break;
    case "arrow":
      throw new Error("Cannot measure arrow as a node");
  }

  const availableTextWidth = Math.max(
    40,
    Math.min(maxTextWidth, maxBoxWidth - padX * 2),
  );
  const lines = wrapText(text, availableTextWidth, fontSize, monospace);
  const contentWidth = Math.max(
    ...lines.map((line) => measureTextWidth(line, fontSize, monospace)),
  );
  const width = Math.ceil(
    Math.min(maxBoxWidth, Math.max(resolvedMinWidth, contentWidth + padX * 2)),
  );
  const lineHeight = Math.ceil(fontSize * LINE_HEIGHT_RATIO);
  const height = Math.ceil(
    Math.max(minHeight, lines.length * lineHeight + padY * 2 + extraTop + 4),
  );

  return {
    item: item as NodeBoardItem,
    seq,
    width,
    height,
    displayText: lines.join("\n"),
  };
};

const toLaidOutNode = (node: MeasuredNode): LaidOutBoardItem => ({
  ...node.item,
  displayText: node.displayText,
  x: node.x,
  y: node.y,
  width: node.width,
  height: node.height,
});

const toLaidOutArrow = (
  item: ArrowBoardItem,
  points: Point[],
): LaidOutArrowItem => {
  const xs = points.map((point) => point.x);
  const ys = points.map((point) => point.y);
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  return {
    ...item,
    x,
    y,
    width: Math.max(...xs) - x,
    height: Math.max(...ys) - y,
    points,
  };
};

const routeVerticalChannelArrow = (
  from: MeasuredNode,
  to: MeasuredNode,
  fromIndex: number,
  toIndex: number,
  rightEdge: number,
  lane: number,
): Point[] => {
  const fromCx = from.x + from.width / 2;
  const toCx = to.x + to.width / 2;
  const fromCy = from.y + from.height / 2;
  const toCy = to.y + to.height / 2;
  const channelX = rightEdge + CHANNEL_OFFSET_X + lane * CHANNEL_LANE_WIDTH;

  if (from.item.id === to.item.id) {
    const y1 = from.y + from.height * 0.3;
    const y2 = from.y + from.height * 0.7;
    return [
      { x: from.x + from.width, y: y1 },
      { x: channelX, y: y1 },
      { x: channelX, y: y2 },
      { x: from.x + from.width, y: y2 },
    ];
  }

  if (Math.abs(fromIndex - toIndex) === 1) {
    return toIndex > fromIndex
      ? [
          { x: fromCx, y: from.y + from.height },
          { x: toCx, y: to.y },
        ]
      : [
          { x: fromCx, y: from.y },
          { x: toCx, y: to.y + to.height },
        ];
  }

  return [
    { x: from.x + from.width, y: fromCy },
    { x: channelX, y: fromCy },
    { x: channelX, y: toCy },
    { x: to.x + to.width, y: toCy },
  ];
};

const layoutDocument = (
  nodes: readonly SequencedBoardItem[],
  arrows: readonly SequencedBoardItem[],
): Map<string, LaidOutBoardItem> => {
  const placed = new Map<string, MeasuredNode>();
  const orderedIds: string[] = [];
  let cursorY = 0;
  let columnRight = DOCUMENT_MAX_BOX_WIDTH;

  for (const entry of nodes) {
    const measured = measureNode(
      entry,
      DOCUMENT_MAX_TEXT_WIDTH,
      120,
      DOCUMENT_MAX_BOX_WIDTH,
    );
    const gap =
      orderedIds.length === 0
        ? 0
        : entry.item.type === "heading"
        ? DOCUMENT_HEADING_GAP_Y
        : DOCUMENT_GAP_Y;
    const node: MeasuredNode = { ...measured, x: 0, y: cursorY + gap };
    placed.set(entry.item.id, node);
    orderedIds.push(entry.item.id);
    columnRight = Math.max(columnRight, node.x + node.width);
    cursorY = node.y + node.height;
  }

  const result = new Map<string, LaidOutBoardItem>();
  for (const node of placed.values()) {
    result.set(node.item.id, toLaidOutNode(node));
  }

  let lane = 0;
  for (const entry of arrows) {
    const arrow = entry.item as ArrowBoardItem;
    const from = placed.get(arrow.from)!;
    const to = placed.get(arrow.to)!;
    const fromIndex = orderedIds.indexOf(arrow.from);
    const toIndex = orderedIds.indexOf(arrow.to);
    const isSelfLoop = fromIndex === toIndex;
    const isSkipLevel = Math.abs(fromIndex - toIndex) > 1;
    const points = routeVerticalChannelArrow(
      from,
      to,
      fromIndex,
      toIndex,
      columnRight,
      lane,
    );
    if (isSelfLoop || isSkipLevel) {
      lane++;
    }
    result.set(arrow.id, toLaidOutArrow(arrow, points));
  }

  return result;
};

const layoutGrid = (
  nodes: readonly SequencedBoardItem[],
  arrows: readonly SequencedBoardItem[],
): Map<string, LaidOutBoardItem> => {
  const count = Math.max(1, nodes.length);
  const columns = Math.min(
    GRID_MAX_COLUMNS,
    Math.max(GRID_MIN_COLUMNS, Math.ceil(Math.sqrt(count))),
  );
  const placed = new Map<string, MeasuredNode>();
  const positions = new Map<string, GridPosition>();
  const rowTops: number[] = [];
  const rowBottoms: number[] = [];
  let cursorY = 0;

  for (let row = 0; row * columns < nodes.length; row++) {
    const rowEntries = nodes.slice(row * columns, (row + 1) * columns);
    const measuredRow = rowEntries.map((entry) =>
      measureNode(entry, GRID_MAX_TEXT_WIDTH, 160, GRID_CELL_WIDTH),
    );
    const rowHeight = Math.max(...measuredRow.map((node) => node.height));
    rowTops.push(cursorY);
    rowBottoms.push(cursorY + rowHeight);

    for (const [col, measured] of measuredRow.entries()) {
      const node: MeasuredNode = {
        ...measured,
        x: col * (GRID_CELL_WIDTH + GRID_GAP_X),
        y: cursorY,
      };
      placed.set(measured.item.id, node);
      positions.set(measured.item.id, { row, col });
    }
    cursorY += rowHeight + GRID_GAP_Y;
  }

  const gutterX = (colBoundary: number): number =>
    colBoundary * (GRID_CELL_WIDTH + GRID_GAP_X) - GRID_GAP_X / 2;

  const gutterY = (rowBoundary: number): number => {
    if (rowBoundary <= 0) {
      return rowTops[0] - GRID_GAP_Y / 2;
    }
    if (rowBoundary >= rowTops.length) {
      return rowBottoms[rowBottoms.length - 1] + GRID_GAP_Y / 2;
    }
    return rowTops[rowBoundary] - GRID_GAP_Y / 2;
  };

  const result = new Map<string, LaidOutBoardItem>();
  for (const node of placed.values()) {
    result.set(node.item.id, toLaidOutNode(node));
  }

  let lane = 0;
  const outerRight = columns * (GRID_CELL_WIDTH + GRID_GAP_X);

  for (const entry of arrows) {
    const arrow = entry.item as ArrowBoardItem;
    const from = placed.get(arrow.from)!;
    const to = placed.get(arrow.to)!;
    const fromPos = positions.get(arrow.from)!;
    const toPos = positions.get(arrow.to)!;
    const fromCx = from.x + from.width / 2;
    const toCx = to.x + to.width / 2;
    const fromCy = from.y + from.height / 2;
    const toCy = to.y + to.height / 2;

    let points: Point[];

    if (arrow.from === arrow.to) {
      const vx =
        fromPos.col + 1 < columns
          ? gutterX(fromPos.col + 1)
          : outerRight + CHANNEL_OFFSET_X + lane * CHANNEL_LANE_WIDTH;
      points = [
        { x: from.x + from.width, y: from.y + from.height * 0.3 },
        { x: vx, y: from.y + from.height * 0.3 },
        { x: vx, y: from.y + from.height * 0.7 },
        { x: from.x + from.width, y: from.y + from.height * 0.7 },
      ];
      lane++;
    } else if (
      fromPos.row === toPos.row &&
      Math.abs(fromPos.col - toPos.col) === 1
    ) {
      points =
        toPos.col > fromPos.col
          ? [
              { x: from.x + from.width, y: fromCy },
              { x: to.x, y: toCy },
            ]
          : [
              { x: from.x, y: fromCy },
              { x: to.x + to.width, y: toCy },
            ];
    } else if (
      fromPos.col === toPos.col &&
      Math.abs(fromPos.row - toPos.row) === 1
    ) {
      points =
        toPos.row > fromPos.row
          ? [
              { x: fromCx, y: from.y + from.height },
              { x: toCx, y: to.y },
            ]
          : [
              { x: fromCx, y: from.y },
              { x: toCx, y: to.y + to.height },
            ];
    } else {
      const exitRight = fromPos.col + 1 < columns;
      const vx = exitRight ? gutterX(fromPos.col + 1) : gutterX(fromPos.col);
      const exitX = exitRight ? from.x + from.width : from.x;
      const hy = gutterY(toPos.row + 1);
      points = [
        { x: exitX, y: fromCy },
        { x: vx, y: fromCy },
        { x: vx, y: hy },
        { x: toCx, y: hy },
        { x: toCx, y: to.y + to.height },
      ];
    }

    result.set(arrow.id, toLaidOutArrow(arrow, points));
  }

  return result;
};

const computeFlowLayers = (
  nodes: readonly SequencedBoardItem[],
  arrows: readonly SequencedBoardItem[],
): { layers: SequencedBoardItem[][]; lastConnectedLayer: number } => {
  const nodeById = new Map(nodes.map((entry) => [entry.item.id, entry]));
  const incoming = new Map<string, string[]>();
  const connectedIds = new Set<string>();

  for (const entry of arrows) {
    const arrow = entry.item as ArrowBoardItem;
    if (!nodeById.has(arrow.from) || !nodeById.has(arrow.to)) {
      continue;
    }
    if (arrow.from === arrow.to) {
      continue;
    }
    connectedIds.add(arrow.from);
    connectedIds.add(arrow.to);
    const list = incoming.get(arrow.to) ?? [];
    if (!list.includes(arrow.from)) {
      list.push(arrow.from);
    }
    incoming.set(arrow.to, list);
  }

  for (const list of incoming.values()) {
    list.sort((a, b) => nodeById.get(a)!.seq - nodeById.get(b)!.seq);
  }

  const ranks = new Map<string, number>();
  const visiting = new Set<string>();

  const visit = (id: string): number => {
    const cached = ranks.get(id);
    if (cached !== undefined) {
      return cached;
    }
    if (visiting.has(id)) {
      return -1;
    }
    visiting.add(id);
    let rank = 0;
    for (const parent of incoming.get(id) ?? []) {
      const parentRank = visit(parent);
      if (parentRank >= 0) {
        rank = Math.max(rank, parentRank + 1);
      }
    }
    visiting.delete(id);
    ranks.set(id, rank);
    return rank;
  };

  for (const entry of nodes) {
    if (connectedIds.has(entry.item.id)) {
      visit(entry.item.id);
    }
  }

  const connectedLayers: SequencedBoardItem[][] = [];
  const unconnected: SequencedBoardItem[] = [];

  for (const entry of nodes) {
    if (!connectedIds.has(entry.item.id)) {
      unconnected.push(entry);
      continue;
    }
    const rank = ranks.get(entry.item.id) ?? 0;
    while (connectedLayers.length <= rank) {
      connectedLayers.push([]);
    }
    connectedLayers[rank].push(entry);
  }

  const lastConnectedLayer = connectedLayers.length - 1;
  for (
    let index = 0;
    index < unconnected.length;
    index += FLOW_UNCONNECTED_PER_ROW
  ) {
    connectedLayers.push(
      unconnected.slice(index, index + FLOW_UNCONNECTED_PER_ROW),
    );
  }

  return { layers: connectedLayers, lastConnectedLayer };
};

const layoutFlow = (
  nodes: readonly SequencedBoardItem[],
  arrows: readonly SequencedBoardItem[],
): Map<string, LaidOutBoardItem> => {
  const { layers, lastConnectedLayer } = computeFlowLayers(nodes, arrows);
  const placed = new Map<string, MeasuredNode>();
  const layerOf = new Map<string, number>();
  const layerTops: number[] = [];
  const layerBottoms: number[] = [];
  const hasTrailingLayers =
    lastConnectedLayer >= 0 && layers.length > lastConnectedLayer + 1;
  let cursorY = 0;
  let rightEdge = 0;

  for (const [layerIndex, layerEntries] of layers.entries()) {
    const measuredLayer = layerEntries.map((entry) =>
      measureNode(
        entry,
        FLOW_MAX_TEXT_WIDTH,
        FLOW_MIN_NODE_WIDTH,
        FLOW_MAX_NODE_WIDTH,
      ),
    );
    const layerWidth =
      measuredLayer.reduce((sum, node) => sum + node.width, 0) +
      Math.max(0, measuredLayer.length - 1) * FLOW_GAP_X;
    let offsetX = -layerWidth / 2;
    let layerHeight = 0;

    for (const measured of measuredLayer) {
      const node: MeasuredNode = {
        ...measured,
        x: offsetX,
        y: cursorY,
      };
      placed.set(measured.item.id, node);
      layerOf.set(measured.item.id, layerIndex);
      offsetX += node.width + FLOW_GAP_X;
      layerHeight = Math.max(layerHeight, node.height);
      rightEdge = Math.max(rightEdge, node.x + node.width);
    }

    layerTops.push(cursorY);
    layerBottoms.push(cursorY + layerHeight);
    const gap =
      hasTrailingLayers && layerIndex === lastConnectedLayer
        ? FLOW_TRAILING_GAP_Y
        : FLOW_LAYER_GAP_Y;
    cursorY += layerHeight + gap;
  }

  const gutterAbove = (layerIndex: number): number =>
    layerIndex <= 0
      ? layerTops[0] - FLOW_LAYER_GAP_Y / 2
      : (layerBottoms[layerIndex - 1] + layerTops[layerIndex]) / 2;

  const gutterBelow = (layerIndex: number): number =>
    layerIndex >= layerTops.length - 1
      ? layerBottoms[layerBottoms.length - 1] + FLOW_LAYER_GAP_Y / 2
      : (layerBottoms[layerIndex] + layerTops[layerIndex + 1]) / 2;

  const result = new Map<string, LaidOutBoardItem>();
  for (const node of placed.values()) {
    result.set(node.item.id, toLaidOutNode(node));
  }

  let lane = 0;
  for (const entry of arrows) {
    const arrow = entry.item as ArrowBoardItem;
    const from = placed.get(arrow.from)!;
    const to = placed.get(arrow.to)!;
    const fromLayer = layerOf.get(arrow.from)!;
    const toLayer = layerOf.get(arrow.to)!;
    const fromCx = from.x + from.width / 2;
    const toCx = to.x + to.width / 2;
    const channelX = rightEdge + CHANNEL_OFFSET_X + lane * CHANNEL_LANE_WIDTH;

    let points: Point[];
    if (arrow.from === arrow.to) {
      const x1 = from.x + from.width * 0.35;
      const x2 = from.x + from.width * 0.65;
      const gy1 = gutterBelow(fromLayer);
      const gy2 = gy1 + CHANNEL_LANE_WIDTH;
      points = [
        { x: x1, y: from.y + from.height },
        { x: x1, y: gy1 },
        { x: channelX, y: gy1 },
        { x: channelX, y: gy2 },
        { x: x2, y: gy2 },
        { x: x2, y: from.y + from.height },
      ];
      lane++;
    } else if (toLayer === fromLayer + 1) {
      points = [
        { x: fromCx, y: from.y + from.height },
        { x: toCx, y: to.y },
      ];
    } else {
      const gy1 = gutterBelow(fromLayer);
      const gy2 = gutterAbove(toLayer);
      points = [
        { x: fromCx, y: from.y + from.height },
        { x: fromCx, y: gy1 },
        { x: channelX, y: gy1 },
        { x: channelX, y: gy2 },
        { x: toCx, y: gy2 },
        { x: toCx, y: to.y },
      ];
      lane++;
    }

    result.set(arrow.id, toLaidOutArrow(arrow, points));
  }

  return result;
};

export const layoutBoardItems = (
  entries: readonly SequencedBoardItem[],
  mode: LayoutMode,
): BoardLayoutResult => {
  const sorted = [...entries].sort((a, b) => a.seq - b.seq);
  const ids = new Set<string>();
  for (const entry of sorted) {
    if (ids.has(entry.item.id)) {
      return {
        ok: false,
        code: "VALIDATION_FAILED",
        message: `Duplicate item id "${entry.item.id}"`,
      };
    }
    ids.add(entry.item.id);
  }

  const items = sorted.map((entry) => entry.item);
  const refs = validateArrowReferences(items);
  if (!refs.ok) {
    return { ok: false, code: refs.code, message: refs.message };
  }

  const nodes = sorted.filter((entry) => entry.item.type !== "arrow");
  const arrows = sorted.filter((entry) => entry.item.type === "arrow");

  const placed =
    mode === "grid"
      ? layoutGrid(nodes, arrows)
      : mode === "flow"
      ? layoutFlow(nodes, arrows)
      : layoutDocument(nodes, arrows);

  return {
    ok: true,
    items: sorted.map((entry) => placed.get(entry.item.id)!),
  };
};
