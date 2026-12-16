import { useEffect } from "react";

import { getFontString } from "@excalidraw/common";
import { CaptureUpdateAction } from "@excalidraw/excalidraw";

import type { ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";

import {
  convertBoardItemsToElements,
  MCP_ELEMENT_ID_PREFIX,
} from "./boardItemsToSkeletons";

import type { BoardSnapshot } from "../../worker/board-types";

const BOARD_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const POLL_INTERVAL_MS = 1500;

const MCP_FONT_STRINGS = [
  getFontString({ fontFamily: 1, fontSize: 30 }),
  getFontString({ fontFamily: 1, fontSize: 18 }),
  getFontString({ fontFamily: 3, fontSize: 16 }),
];

const waitForMcpFonts = async (): Promise<void> => {
  if (typeof document === "undefined" || !document.fonts) {
    return;
  }

  await Promise.allSettled(
    MCP_FONT_STRINGS.map((fontString) => document.fonts.load(fontString)),
  );
  await document.fonts.ready;
};

export const readMcpBoardId = (search: string): string | null => {
  const boardId = new URLSearchParams(search).get("boardId");
  return boardId && BOARD_ID_PATTERN.test(boardId) ? boardId : null;
};

const isExpectedBoardSnapshot = (
  value: unknown,
  expectedBoardId: string,
): value is BoardSnapshot => {
  if (!value || typeof value !== "object") {
    return false;
  }

  const candidate = value as {
    boardId?: unknown;
    version?: unknown;
    layoutMode?: unknown;
    items?: unknown;
  };

  return (
    candidate.boardId === expectedBoardId &&
    typeof candidate.version === "number" &&
    Number.isSafeInteger(candidate.version) &&
    candidate.version >= 0 &&
    (candidate.layoutMode === "document" ||
      candidate.layoutMode === "grid" ||
      candidate.layoutMode === "flow") &&
    Array.isArray(candidate.items)
  );
};

const parseBoardSnapshot = (
  payload: unknown,
  expectedBoardId: string,
): BoardSnapshot => {
  if (!payload || typeof payload !== "object") {
    throw new Error("Invalid MCP board response");
  }

  const envelope = payload as {
    ok?: unknown;
    board?: unknown;
  };

  if (
    envelope.ok !== true ||
    !isExpectedBoardSnapshot(envelope.board, expectedBoardId)
  ) {
    throw new Error("Invalid MCP board response");
  }

  return envelope.board;
};

export const useMcpBoardSync = ({
  excalidrawAPI,
  initialStatePromise,
}: {
  excalidrawAPI: ExcalidrawImperativeAPI | null;
  initialStatePromise: Promise<unknown>;
}): void => {
  const boardId = readMcpBoardId(window.location.search);

  useEffect(() => {
    if (!boardId || !excalidrawAPI) {
      return;
    }

    let stopped = false;
    let inFlight = false;
    let etag: string | null = null;
    let appliedVersion = -1;
    let activeController: AbortController | null = null;

    const poll = async (): Promise<void> => {
      if (stopped || inFlight) {
        return;
      }

      inFlight = true;
      const controller = new AbortController();
      activeController = controller;

      try {
        const headers: Record<string, string> = {
          Accept: "application/json",
        };

        if (etag) {
          headers["If-None-Match"] = etag;
        }

        const response = await fetch(
          `/api/board?boardId=${encodeURIComponent(boardId)}`,
          {
            method: "GET",
            headers,
            cache: "no-store",
            signal: controller.signal,
          },
        );

        if (response.status === 304) {
          return;
        }

        if (!response.ok) {
          throw new Error(
            `MCP board request failed with HTTP ${response.status}`,
          );
        }

        const payload: unknown = await response.json();
        const board = parseBoardSnapshot(payload, boardId);
        const nextEtag = response.headers.get("ETag");

        if (stopped || board.version <= appliedVersion) {
          return;
        }

        const generatedElements = convertBoardItemsToElements(board.items);

        if (stopped) {
          return;
        }

        const preservedElements = excalidrawAPI
          .getSceneElementsIncludingDeleted()
          .filter((element) => !element.id.startsWith(MCP_ELEMENT_ID_PREFIX));

        excalidrawAPI.updateScene({
          elements: [...preservedElements, ...generatedElements],
          captureUpdate: CaptureUpdateAction.NEVER,
        });

        appliedVersion = board.version;
        etag = nextEtag;
      } catch (error) {
        if (!stopped && !controller.signal.aborted) {
          console.warn("MCP board sync failed", error);
        }
      } finally {
        if (activeController === controller) {
          activeController = null;
        }
        inFlight = false;
      }
    };

    let intervalId: number | null = null;

    const startPolling = async (): Promise<void> => {
      try {
        await initialStatePromise;
        await waitForMcpFonts();
      } catch (error) {
        if (!stopped) {
          console.warn("MCP board initialization failed", error);
        }
        return;
      }

      if (stopped) {
        return;
      }

      await poll();

      if (stopped) {
        return;
      }

      intervalId = window.setInterval(() => {
        void poll();
      }, POLL_INTERVAL_MS);
    };

    void startPolling();

    return () => {
      stopped = true;
      if (intervalId !== null) {
        window.clearInterval(intervalId);
      }
      activeController?.abort();
    };
  }, [boardId, excalidrawAPI, initialStatePromise]);
};
