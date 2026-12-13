import { useCallback, useEffect, useRef, useState } from "react";

import { newEmbeddableElement } from "@excalidraw/element";
import {
  CaptureUpdateAction,
  viewportCoordsToSceneCoords,
} from "@excalidraw/excalidraw";
import Spinner from "@excalidraw/excalidraw/components/Spinner";

import type {
  ExcalidrawElement,
  ExcalidrawEmbeddableElement,
  NonDeleted,
} from "@excalidraw/element/types";
import type {
  ExcalidrawImperativeAPI,
  ExcalidrawProps,
} from "@excalidraw/excalidraw/types";

import type { CSSProperties } from "react";

const VSCODE_APP_ID = "openlabs-vscode";
const VSCODE_PORT = 8080;
const VSCODE_PLACEHOLDER_LINK = "https://openlabs-vscode.daytonaproxy01.net";
const VSCODE_PREVIEW_ENDPOINT = "/api/vscode";
const PREVIEW_EXPIRY_BUFFER_MS = 10_000;

type VSCodePreview = {
  url: string;
  expiresAt: string | number;
};

const isVSCodeEmbeddable = (
  element: ExcalidrawElement,
): element is NonDeleted<ExcalidrawEmbeddableElement> =>
  !element.isDeleted &&
  element.type === "embeddable" &&
  element.customData?.app === VSCODE_APP_ID;

const getExpiryTimestamp = (expiresAt: string | number): number | null => {
  if (typeof expiresAt === "number") {
    if (!Number.isFinite(expiresAt) || expiresAt <= 0) {
      return null;
    }
    return expiresAt < 1e12 ? expiresAt * 1000 : expiresAt;
  }
  const timestamp = Date.parse(expiresAt);
  return Number.isNaN(timestamp) ? null : timestamp;
};

const isPreviewExpired = (preview: VSCodePreview): boolean => {
  const timestamp = getExpiryTimestamp(preview.expiresAt);
  return (
    timestamp !== null && Date.now() >= timestamp - PREVIEW_EXPIRY_BUFFER_MS
  );
};

const parsePreviewResponse = (data: unknown): VSCodePreview => {
  if (
    !data ||
    typeof data !== "object" ||
    typeof (data as Partial<VSCodePreview>).url !== "string" ||
    !(data as VSCodePreview).url.startsWith("https://") ||
    (typeof (data as Partial<VSCodePreview>).expiresAt !== "string" &&
      (typeof (data as Partial<VSCodePreview>).expiresAt !== "number" ||
        !Number.isFinite((data as VSCodePreview).expiresAt)))
  ) {
    throw new Error("Invalid preview response");
  }
  return data as VSCodePreview;
};

const statusContainerStyle: CSSProperties = {
  display: "flex",
  flexDirection: "column",
  alignItems: "center",
  justifyContent: "center",
  gap: "0.75rem",
  width: "100%",
  height: "100%",
  padding: "1.5rem",
  boxSizing: "border-box",
  textAlign: "center",
  fontFamily: "Assistant, sans-serif",
  color: "var(--color-on-surface, #1b1b1b)",
  background: "var(--island-bg-color, #ffffff)",
};

const statusTitleStyle: CSSProperties = {
  fontSize: "1rem",
  fontWeight: 600,
};

const statusDetailStyle: CSSProperties = {
  fontSize: "0.8125rem",
  lineHeight: 1.4,
  opacity: 0.75,
  overflowWrap: "anywhere",
};

const retryButtonStyle: CSSProperties = {
  marginTop: "0.25rem",
  padding: "0.375rem 1rem",
  border: "1px solid var(--button-border-color, #d0d0d0)",
  borderRadius: "0.5rem",
  background: "var(--button-bg, #f1f3f5)",
  color: "inherit",
  fontFamily: "inherit",
  fontSize: "0.875rem",
  fontWeight: 500,
  cursor: "pointer",
};

const refreshingBadgeStyle: CSSProperties = {
  position: "absolute",
  right: "0.5rem",
  bottom: "0.5rem",
  display: "flex",
  alignItems: "center",
  gap: "0.375rem",
  padding: "0.25rem 0.5rem",
  borderRadius: "0.375rem",
  background: "rgba(0, 0, 0, 0.65)",
  color: "#fff",
  fontSize: "0.75rem",
  fontFamily: "Assistant, sans-serif",
  pointerEvents: "none",
};

const VSCodeEmbeddableContent = ({
  preview,
  isPending,
  error,
  onRetry,
}: {
  preview: VSCodePreview | null;
  isPending: boolean;
  error: string | null;
  onRetry: () => void;
}) => {
  const [loadedUrl, setLoadedUrl] = useState<string | null>(null);
  const hasValidPreview = preview !== null && !isPreviewExpired(preview);

  if (!hasValidPreview) {
    return (
      <div
        style={statusContainerStyle}
        onKeyDown={(event) => event.stopPropagation()}
        onKeyUp={(event) => event.stopPropagation()}
      >
        {isPending || !error ? (
          <>
            <Spinner size="1.75rem" />
            <div style={statusTitleStyle}>Starting VS Code…</div>
            <div style={statusDetailStyle}>
              Preparing your cloud workspace. This can take a minute.
            </div>
          </>
        ) : (
          <>
            <div
              style={{
                ...statusTitleStyle,
                color: "var(--color-danger, #e03131)",
              }}
            >
              VS Code failed to load
            </div>
            <div style={statusDetailStyle}>{error}</div>
            <button
              type="button"
              style={retryButtonStyle}
              onPointerDown={(event) => event.stopPropagation()}
              onClick={(event) => {
                event.stopPropagation();
                onRetry();
              }}
            >
              Retry
            </button>
          </>
        )}
      </div>
    );
  }

  return (
    <div
      style={{ position: "relative", width: "100%", height: "100%" }}
      onKeyDown={(event) => event.stopPropagation()}
      onKeyUp={(event) => event.stopPropagation()}
    >
      <iframe
        src={preview.url}
        title="VS Code"
        style={{
          display: "block",
          width: "100%",
          height: "100%",
          border: 0,
          background: "#1e1e1e",
        }}
        sandbox="allow-same-origin allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-downloads allow-modals"
        allow="clipboard-read; clipboard-write; fullscreen"
        allowFullScreen
        referrerPolicy="no-referrer-when-downgrade"
        onLoad={() => setLoadedUrl(preview.url)}
      />
      {loadedUrl !== preview.url && (
        <div
          style={{
            ...statusContainerStyle,
            position: "absolute",
            inset: 0,
          }}
        >
          <Spinner size="1.75rem" />
          <div style={statusTitleStyle}>Loading VS Code editor…</div>
        </div>
      )}
      {isPending && loadedUrl === preview.url && (
        <div style={refreshingBadgeStyle}>
          <Spinner size="0.875rem" />
          Refreshing…
        </div>
      )}
    </div>
  );
};

export const useVSCodeEmbeddable = ({
  excalidrawAPI,
}: {
  excalidrawAPI: ExcalidrawImperativeAPI | null;
}) => {
  const [previews, setPreviews] = useState<ReadonlyMap<string, VSCodePreview>>(
    () => new Map(),
  );
  const [pendingIds, setPendingIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [failures, setFailures] = useState<ReadonlyMap<string, string>>(
    () => new Map(),
  );
  const [isCreatingVSCode, setIsCreatingVSCode] = useState(false);

  const previewsRef = useRef<Map<string, VSCodePreview>>(new Map());
  const failuresRef = useRef<Map<string, string>>(new Map());
  const inFlightRef = useRef(new Map<string, Promise<boolean>>());
  const creatingRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const ensurePreview = useCallback(
    (
      elementId: string,
      { force = false }: { force?: boolean } = {},
    ): Promise<boolean> => {
      const inFlight = inFlightRef.current.get(elementId);
      if (inFlight) {
        return inFlight;
      }

      const currentPreview = previewsRef.current.get(elementId);
      if (currentPreview && !force && !isPreviewExpired(currentPreview)) {
        return Promise.resolve(true);
      }

      if (!force && failuresRef.current.has(elementId)) {
        return Promise.resolve(false);
      }

      setPendingIds((prev) => {
        const next = new Set(prev);
        next.add(elementId);
        return next;
      });
      failuresRef.current = new Map(failuresRef.current);
      failuresRef.current.delete(elementId);
      setFailures(failuresRef.current);

      const request = (async () => {
        const response = await fetch(VSCODE_PREVIEW_ENDPOINT, {
          method: "POST",
          headers: { Accept: "application/json" },
        });
        if (!response.ok) {
          throw new Error(`Preview request failed (${response.status})`);
        }
        return parsePreviewResponse(await response.json());
      })()
        .then((preview) => {
          if (mountedRef.current) {
            const next = new Map(previewsRef.current);
            next.set(elementId, preview);
            previewsRef.current = next;
            setPreviews(next);
          }
          return true;
        })
        .catch((error: unknown) => {
          if (mountedRef.current) {
            const message =
              error instanceof Error && error.message
                ? error.message
                : "Failed to start VS Code";
            failuresRef.current = new Map(failuresRef.current).set(
              elementId,
              message,
            );
            setFailures(failuresRef.current);
          }
          return false;
        })
        .finally(() => {
          inFlightRef.current.delete(elementId);
          if (mountedRef.current) {
            setPendingIds((prev) => {
              const next = new Set(prev);
              next.delete(elementId);
              return next;
            });
          }
        });

      inFlightRef.current.set(elementId, request);
      return request;
    },
    [],
  );

  useEffect(() => {
    if (!excalidrawAPI) {
      return;
    }

    const syncPreviews = (elements: readonly ExcalidrawElement[]) => {
      for (const element of elements) {
        if (
          isVSCodeEmbeddable(element) &&
          !failuresRef.current.has(element.id)
        ) {
          void ensurePreview(element.id);
        }
      }
    };

    syncPreviews(excalidrawAPI.getSceneElements());

    return excalidrawAPI.onChange((elements) => {
      syncPreviews(elements);
    });
  }, [excalidrawAPI, ensurePreview]);

  const createVSCodeElement = useCallback(async () => {
    if (!excalidrawAPI || creatingRef.current) {
      return;
    }

    creatingRef.current = true;
    setIsCreatingVSCode(true);

    try {
      const appState = excalidrawAPI.getAppState();
      const width = 960;
      const height = 600;
      const center = viewportCoordsToSceneCoords(
        {
          clientX: appState.offsetLeft + appState.width / 2,
          clientY: appState.offsetTop + appState.height / 2,
        },
        appState,
      );

      const element = newEmbeddableElement({
        type: "embeddable",
        x: center.x - width / 2,
        y: center.y - height / 2,
        width,
        height,
        strokeColor: "transparent",
        backgroundColor: "transparent",
        locked: false,
        link: VSCODE_PLACEHOLDER_LINK,
        customData: {
          app: VSCODE_APP_ID,
          port: VSCODE_PORT,
        },
      });

      excalidrawAPI.updateScene({
        elements: [
          ...excalidrawAPI.getSceneElementsIncludingDeleted(),
          element,
        ],
        appState: {
          selectedElementIds: { [element.id]: true },
        },
        captureUpdate: CaptureUpdateAction.IMMEDIATELY,
      });

      const succeeded = await ensurePreview(element.id);
      if (!succeeded && mountedRef.current) {
        excalidrawAPI.setToast({
          message:
            "VS Code failed to start. Click the element on the canvas to retry.",
          closable: true,
        });
      }
    } finally {
      creatingRef.current = false;
      if (mountedRef.current) {
        setIsCreatingVSCode(false);
      }
    }
  }, [excalidrawAPI, ensurePreview]);

  const renderEmbeddable = useCallback<
    NonNullable<ExcalidrawProps["renderEmbeddable"]>
  >(
    (element) => {
      if (!isVSCodeEmbeddable(element)) {
        return null;
      }

      return (
        <VSCodeEmbeddableContent
          preview={previews.get(element.id) ?? null}
          isPending={pendingIds.has(element.id)}
          error={failures.get(element.id) ?? null}
          onRetry={() => {
            void ensurePreview(element.id, { force: true });
          }}
        />
      );
    },
    [previews, pendingIds, failures, ensurePreview],
  );

  return {
    renderEmbeddable,
    createVSCodeElement,
    isCreatingVSCode,
  };
};
