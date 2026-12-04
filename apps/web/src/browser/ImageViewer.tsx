import {
  FileWarning,
  MessageSquare,
  X,
} from "lucide-react";
import { useCallback, useContext, useEffect, useRef, useState, type CSSProperties, type JSX } from "react";
import type { AnnotationAnchor, AnnotationRecord } from "@bot-factory/shared";
import { AttachmentActions, AttachmentDestinations } from "./AttachmentActions";
import type { ComposerAttachment, ImageZoomMode } from "./types";

export interface ImageViewerProps {
  projectId: string;
  filePath: string;
  annotate?: boolean;
  annotations?: AnnotationRecord[];
  zoom: ImageZoomMode;
  focusAnnotationId?: string | null;
  focusNonce?: number;
  artifactVersion?: number;
  onPickAnchor?: (anchor: AnnotationAnchor) => void;
  onImportToChat?: (attachment: ComposerAttachment, destinationKey?: string) => boolean;
}


interface DraftRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

interface PendingImageComment {
  pin?: { x: number; y: number };
  rect?: DraftRect;
  anchorX: number;
  anchorY: number;
}

export function ImageViewer({
  projectId,
  filePath,
  annotations = [],
  zoom,
  focusAnnotationId,
  focusNonce = 0,
  artifactVersion = 0,
  onPickAnchor,
  onImportToChat,
}: ImageViewerProps): JSX.Element {
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const stageBoxRef = useRef<HTMLDivElement | null>(null);

  const drawStartRef = useRef<{ x: number; y: number } | null>(null);
  const panStartRef = useRef<{ clientX: number; clientY: number; scrollLeft: number; scrollTop: number } | null>(null);
  const draftRectRef = useRef<DraftRect | null>(null);
  const spaceDownRef = useRef(false);


  const [draftRect, setDraftRect] = useState<DraftRect | null>(null);
  const [pendingComment, setPendingComment] = useState<PendingImageComment | null>(null);
  const [commentText, setCommentText] = useState("");
  const commentInputRef = useRef<HTMLInputElement | null>(null);

  const [loadError, setLoadError] = useState(false);
  const [isPanning, setIsPanning] = useState(false);
  const [statusMessage, setStatusMessage] = useState<{ tone: "success" | "error"; text: string } | null>(null);
  const [naturalSize, setNaturalSize] = useState<{ w: number; h: number } | null>(null);
  const [viewportSize, setViewportSize] = useState<{ w: number; h: number }>({ w: 560, h: 480 });
  const statusTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const artifactUrl =
    `/api/projects/${encodeURIComponent(projectId)}/artifact?path=${encodeURIComponent(filePath)}` +
    (artifactVersion > 0 ? `&v=${artifactVersion}` : "");
  const activeSrc = artifactUrl;
  const isSvg = filePath.toLowerCase().endsWith(".svg");

  useEffect(() => {
    return () => {
      if (statusTimerRef.current !== null) clearTimeout(statusTimerRef.current);
    };
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.code === "Space" && !(e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement)) {
        spaceDownRef.current = true;
      } else if (e.key === "Escape" && pendingComment) {
        setPendingComment(null);
        setCommentText("");
      }
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.code === "Space") spaceDownRef.current = false;
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
    };
  }, [pendingComment]);

  useEffect(() => {
    void projectId;
    void filePath;
    setStatusMessage(null);
  }, [projectId, filePath]);

  useEffect(() => {
    void artifactUrl;
    setPendingComment(null);
    setCommentText("");
  }, [artifactUrl]);

  useEffect(() => {
    void activeSrc;
    setLoadError(false);
    setDraftRect(null);
    draftRectRef.current = null;
    const img = imgRef.current;
    if (img?.complete && img.naturalWidth > 0 && img.naturalHeight > 0) {
      setNaturalSize({ w: img.naturalWidth, h: img.naturalHeight });
    } else {
      setNaturalSize(null);
    }
  }, [activeSrc]);

  useEffect(() => {
    if (pendingComment) {
      setTimeout(() => commentInputRef.current?.focus(), 0);
    }
  }, [pendingComment]);

  useEffect(() => {
    void focusNonce;
    if (!focusAnnotationId || !viewportRef.current) return;
    const escaped =
      typeof CSS !== "undefined" && typeof CSS.escape === "function"
        ? CSS.escape(focusAnnotationId)
        : focusAnnotationId.replace(/"/g, '\\"');
    const marker = viewportRef.current.querySelector(`[data-annotation-id="${escaped}"]`);
    if (marker && typeof marker.scrollIntoView === "function") {
      marker.scrollIntoView({ behavior: "smooth", block: "center", inline: "center" });
    }
  }, [focusAnnotationId, focusNonce]);

  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const sync = () => {
      setViewportSize({
        w: Math.max(200, el.clientWidth),
        h: Math.max(200, el.clientHeight),
      });
    };
    sync();
    const ro = new ResizeObserver(sync);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const showTempStatus = (tone: "success" | "error", text: string) => {
    setStatusMessage({ tone, text });
    if (statusTimerRef.current !== null) clearTimeout(statusTimerRef.current);
    statusTimerRef.current = setTimeout(() => {
      setStatusMessage(null);
      statusTimerRef.current = null;
    }, 3000);
  };

  const normFromPointer = (clientX: number, clientY: number) => {
    const img = imgRef.current;
    if (!img) return { x: 0, y: 0, widthPx: 0, heightPx: 0 };
    const rect = img.getBoundingClientRect();
    const widthPx = Math.max(1, rect.width);
    const heightPx = Math.max(1, rect.height);
    return {
      x: Math.min(1, Math.max(0, (clientX - rect.left) / widthPx)),
      y: Math.min(1, Math.max(0, (clientY - rect.top) / heightPx)),
      widthPx,
      heightPx,
    };
  };

  const loadRenderableImage = useCallback(async (): Promise<HTMLImageElement | null> => {
    const el = imgRef.current;
    if (el?.complete && el.naturalWidth > 0 && el.naturalHeight > 0) {
      return el;
    }
    return await new Promise((resolve) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => resolve(null);
      img.src = activeSrc;
    });
  }, [activeSrc]);

  const exportOffscreenDataUrl = useCallback(
    async (opts?: {
      highlightRect?: DraftRect;
      highlightPin?: { x: number; y: number };
      maxEdge?: number;
      mime?: string;
    }): Promise<string | undefined> => {
      const baseImg = await loadRenderableImage();
      if (!baseImg) return undefined;

      const baseW = Math.max(1, baseImg.naturalWidth || 960);
      const baseH = Math.max(1, baseImg.naturalHeight || 560);

      const composite = document.createElement("canvas");
      composite.width = baseW;
      composite.height = baseH;
      const ctx = composite.getContext("2d");
      if (!ctx) return undefined;

      ctx.drawImage(baseImg, 0, 0, baseW, baseH);
      const lineWidth = Math.max(2, Math.round(Math.min(baseW, baseH) * 0.0055));

      const rootCs = typeof document !== "undefined" ? getComputedStyle(document.documentElement) : null;
      const pendingStroke = rootCs?.getPropertyValue("--image-marker-pending").trim() || "currentColor";
      const ringStroke = rootCs?.getPropertyValue("--image-marker-ring").trim() || "white";

      if (opts?.highlightRect) {
        ctx.save();
        ctx.strokeStyle = pendingStroke;
        ctx.lineWidth = Math.max(3, lineWidth * 1.2);
        ctx.strokeRect(
          opts.highlightRect.x * baseW,
          opts.highlightRect.y * baseH,
          opts.highlightRect.w * baseW,
          opts.highlightRect.h * baseH,
        );
        ctx.restore();
      }

      if (opts?.highlightPin) {
        const px = opts.highlightPin.x * baseW;
        const py = opts.highlightPin.y * baseH;
        const r = Math.max(8, Math.round(Math.min(baseW, baseH) * 0.018));
        ctx.save();
        ctx.fillStyle = pendingStroke;
        ctx.strokeStyle = ringStroke;
        ctx.lineWidth = Math.max(2, Math.round(r * 0.28));
        ctx.beginPath();
        ctx.arc(px, py, r, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
        ctx.restore();
      }

      let sx = 0;
      let sy = 0;
      let sw = baseW;
      let sh = baseH;
      if (opts?.highlightRect) {
        const pad = 0.06;
        const rx = Math.max(0, opts.highlightRect.x - pad);
        const ry = Math.max(0, opts.highlightRect.y - pad);
        const rx2 = Math.min(1, opts.highlightRect.x + opts.highlightRect.w + pad);
        const ry2 = Math.min(1, opts.highlightRect.y + opts.highlightRect.h + pad);
        sx = Math.floor(rx * baseW);
        sy = Math.floor(ry * baseH);
        sw = Math.max(1, Math.ceil((rx2 - rx) * baseW));
        sh = Math.max(1, Math.ceil((ry2 - ry) * baseH));
      } else if (opts?.highlightPin) {
        const win = 0.45;
        const rx = Math.max(0, Math.min(1 - win, opts.highlightPin.x - win / 2));
        const ry = Math.max(0, Math.min(1 - win, opts.highlightPin.y - win / 2));
        sx = Math.floor(rx * baseW);
        sy = Math.floor(ry * baseH);
        sw = Math.max(1, Math.min(baseW - sx, Math.ceil(win * baseW)));
        sh = Math.max(1, Math.min(baseH - sy, Math.ceil(win * baseH)));
      }

      let outW = sw;
      let outH = sh;
      if (opts?.maxEdge && Math.max(sw, sh) > opts.maxEdge) {
        const scale = opts.maxEdge / Math.max(sw, sh);
        outW = Math.max(1, Math.round(sw * scale));
        outH = Math.max(1, Math.round(sh * scale));
      }

      const outCanvas = document.createElement("canvas");
      outCanvas.width = outW;
      outCanvas.height = outH;
      const outCtx = outCanvas.getContext("2d");
      if (!outCtx) return undefined;
      outCtx.drawImage(composite, sx, sy, sw, sh, 0, 0, outW, outH);

      try {
        return outCanvas.toDataURL(opts?.mime ?? "image/png", 0.92);
      } catch {
        return undefined;
      }
    },
    [loadRenderableImage],
  );

  const destinations = useContext(AttachmentDestinations);
  const [addingAttachment, setAddingAttachment] = useState(false);
  const handleAddSnapshotToChat = async (destinationKey?: string) => {
    setAddingAttachment(true);
    try {
      const thumbnailDataUrl = await exportOffscreenDataUrl({ maxEdge: 720, mime: "image/png" });
      const label = filePath.split("/").pop() ?? filePath;
      if (onImportToChat) {
        const added = onImportToChat({
          id: `att_img_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          kind: "image_comment",
          filePath,
          label,
          comment: "Image preview",
          thumbnailDataUrl,
        }, destinationKey);
        if (added && !destinations) showTempStatus("success", "Added to chat composer");
      } else if (onPickAnchor) {
        onPickAnchor({ kind: "image", filePath, pin: { x: 0.5, y: 0.5 } });
      }
    } catch (err) {
      showTempStatus("error", err instanceof Error ? err.message : String(err));
    } finally {
      setAddingAttachment(false);
    }
  };

  const submitCommentPopover = async (destinationKey?: string) => {
    if (!pendingComment) return;
    const trimmed = commentText.trim();
    if (!trimmed) return;
    setAddingAttachment(true);
    try {
      const thumbnailDataUrl = await exportOffscreenDataUrl({
        highlightRect: pendingComment.rect,
        highlightPin: pendingComment.pin,
        maxEdge: 480,
        mime: "image/png",
      });
      const label = filePath.split("/").pop() ?? filePath;
      if (onImportToChat) {
        if (!onImportToChat({
          id: `att_img_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          kind: "image_comment",
          filePath,
          label,
          comment: trimmed,
          thumbnailDataUrl,
          ...(pendingComment.rect ? { region: pendingComment.rect } : {}),
        }, destinationKey)) return;
      } else if (onPickAnchor) {
        onPickAnchor(
          pendingComment.rect
            ? { kind: "image", filePath, rect: pendingComment.rect }
            : { kind: "image", filePath, pin: pendingComment.pin ?? { x: 0.5, y: 0.5 } },
        );
      }
      setPendingComment(null);
      setCommentText("");
    } catch (err) {
      showTempStatus("error", err instanceof Error ? err.message : String(err));
    } finally {
      setAddingAttachment(false);
    }
  };

  const maxFitWidth = Math.max(120, viewportSize.w - 48);
  const maxFitHeight = Math.max(120, viewportSize.h - 112);
  const hasNatural = Boolean(naturalSize && naturalSize.w > 0 && naturalSize.h > 0);
  const naturalAspect = hasNatural && naturalSize ? naturalSize.w / naturalSize.h : null;

  const imgStyle: CSSProperties = (() => {
    const baseStyle: CSSProperties = {
      display: "block",
      borderRadius: "var(--radius-md)",
      userSelect: "none",
    };

    if (zoom === "fit") {
      if (naturalSize && naturalAspect) {
        if (isSvg) {
          const maxByHeight = maxFitHeight * naturalAspect;
          const fitWidth = Math.max(1, Math.floor(Math.min(maxFitWidth, maxByHeight)));
          const fitHeight = Math.min(maxFitHeight, Math.max(1, Math.round(fitWidth / naturalAspect)));
          return {
            ...baseStyle,
            width: fitWidth,
            height: fitHeight,
            maxWidth: maxFitWidth,
            maxHeight: maxFitHeight,
          };
        }
        const scale = Math.min(1, maxFitWidth / naturalSize.w, maxFitHeight / naturalSize.h);
        return {
          ...baseStyle,
          width: Math.max(1, Math.round(naturalSize.w * scale)),
          height: Math.max(1, Math.round(naturalSize.h * scale)),
          maxWidth: maxFitWidth,
          maxHeight: maxFitHeight,
        };
      }

      if (isSvg) {
        const fallbackWidth = Math.min(720, maxFitWidth);
        const fallbackHeight = Math.min(maxFitHeight, Math.max(120, Math.round(fallbackWidth * (9 / 16))));
        return {
          ...baseStyle,
          width: fallbackWidth,
          height: fallbackHeight,
          maxWidth: maxFitWidth,
          maxHeight: maxFitHeight,
        };
      }

      return {
        ...baseStyle,
        width: "auto",
        height: "auto",
        maxWidth: maxFitWidth,
        maxHeight: maxFitHeight,
      };
    }

    const baseWidth = hasNatural && naturalSize ? naturalSize.w : isSvg ? 720 : 640;
    const zoomScale = zoom === "75%" ? 0.75 : 1;
    const zoomedWidth = Math.max(80, Math.round(baseWidth * zoomScale));
    const zoomedHeight = naturalAspect
      ? Math.max(1, Math.round(zoomedWidth / naturalAspect))
      : isSvg
        ? Math.max(1, Math.round(zoomedWidth * (9 / 16)))
        : "auto";
    return {
      ...baseStyle,
      width: zoomedWidth,
      height: zoomedHeight,
      maxWidth: "none",
      maxHeight: "none",
    };
  })();


  return (
    <div
      ref={viewportRef}
      className="iab-image-stage"
      onPointerDown={(e) => {
        if ((e.button === 1 || (e.button === 0 && spaceDownRef.current)) && viewportRef.current) {
          e.preventDefault();
          panStartRef.current = {
            clientX: e.clientX,
            clientY: e.clientY,
            scrollLeft: viewportRef.current.scrollLeft,
            scrollTop: viewportRef.current.scrollTop,
          };
          setIsPanning(true);
          try {
            (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
          } catch {
            // Ignore.
          }
        }
      }}
      onPointerMove={(e) => {
        const pan = panStartRef.current;
        if (!pan || !viewportRef.current) return;
        viewportRef.current.scrollLeft = pan.scrollLeft - (e.clientX - pan.clientX);
        viewportRef.current.scrollTop = pan.scrollTop - (e.clientY - pan.clientY);
      }}
      onPointerUp={() => {
        panStartRef.current = null;
        setIsPanning(false);
      }}
      onPointerCancel={() => {
        panStartRef.current = null;
        setIsPanning(false);
      }}
      style={{
        height: "100%",
        width: "100%",
        overflow: zoom === "fit" ? "hidden" : "auto",
        backgroundColor: "var(--stage-3d-bg, var(--bg-surface-subtle))",
        backgroundImage: "radial-gradient(var(--border-strong) 1px, transparent 1px)",
        backgroundSize: "16px 16px",
        position: "relative",
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
      }}
    >
      {statusMessage && (
        <div
          role="status"
          className={`pill ${statusMessage.tone === "error" ? "danger" : "success"}`}
          style={{
            position: "absolute",
            top: 10,
            right: 12,
            zIndex: 15,
            boxShadow: "var(--shadow-popover)",
          }}
        >
          {statusMessage.text}
        </div>
      )}

      <div
        style={{
          flex: 1,
          minWidth: "100%",
          minHeight: "100%",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          padding: "20px 24px 84px",
        }}
      >
        {loadError ? (
          <div
            style={{
              color: "var(--ink-muted)",
              fontSize: "var(--text-sm)",
              display: "flex",
              alignItems: "center",
              gap: 8,
              background: "var(--bg-elevated, var(--bg-canvas))",
              padding: "10px 14px",
              borderRadius: "var(--radius-md)",
              border: "1px solid var(--border-hairline)",
            }}
          >
            <FileWarning size={14} strokeWidth={1.6} />
            <span>Failed to load image artifact.</span>
          </div>
        ) : (
          <div
            ref={stageBoxRef}
            className="img-stage iab-img-stage"
            style={{
              position: "relative",
              display: "inline-block",
              lineHeight: 0,
              flexShrink: 0,
              borderRadius: "var(--radius-md)",
              border: "1px solid var(--border-hairline)",
              background: "var(--bg-canvas)",
              boxShadow: "0 1px 4px rgba(0, 0, 0, 0.08)",
              cursor: isPanning ? "grabbing" : "crosshair",
              touchAction: "none",
            }}
            onPointerDown={(e) => {
              if (e.button !== 0 || spaceDownRef.current) return;
              const target = e.target as HTMLElement | null;
              if (target?.closest(".iab-image-comment-popover")) return;
              e.stopPropagation();
              const p = normFromPointer(e.clientX, e.clientY);
              drawStartRef.current = { x: p.x, y: p.y };
              try {
                (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
              } catch {
                // Ignore.
              }

            }}
            onPointerMove={(e) => {
              const start = drawStartRef.current;
              if (!start) return;
              const cur = normFromPointer(e.clientX, e.clientY);
              const dx = Math.abs(cur.x - start.x) * cur.widthPx;
              const dy = Math.abs(cur.y - start.y) * cur.heightPx;
              if (dx > 8 || dy > 8) {
                const next: DraftRect = {
                  x: Math.min(start.x, cur.x),
                  y: Math.min(start.y, cur.y),
                  w: Math.abs(cur.x - start.x),
                  h: Math.abs(cur.y - start.y),
                };
                draftRectRef.current = next;
                setDraftRect(next);
              }
            }}
            onPointerUp={(e) => {
              const start = drawStartRef.current;
              drawStartRef.current = null;
              const finalRect = draftRectRef.current;
              draftRectRef.current = null;
              setDraftRect(null);

              if (!start) return;

              setCommentText("");
              if (finalRect && finalRect.w > 0.006 && finalRect.h > 0.006) {
                setPendingComment({
                  rect: finalRect,
                  anchorX: Math.min(0.85, Math.max(0.15, finalRect.x + finalRect.w / 2)),
                  anchorY: Math.min(0.85, finalRect.y + finalRect.h),
                });
              } else {
                const p = normFromPointer(e.clientX, e.clientY);
                setPendingComment({
                  pin: { x: p.x, y: p.y },
                  anchorX: Math.min(0.85, Math.max(0.15, p.x)),
                  anchorY: Math.min(0.85, p.y),
                });
              }
            }}
            onPointerCancel={() => {
              drawStartRef.current = null;
              draftRectRef.current = null;
              setDraftRect(null);
            }}
          >
            <img
              ref={imgRef}
              src={activeSrc}
              alt={filePath}
              draggable={false}
              onLoad={(e) => {
                const img = e.currentTarget;
                setNaturalSize({ w: img.naturalWidth, h: img.naturalHeight });
              }}
              onError={() => setLoadError(true)}
              style={imgStyle}
            />


            {/* Existing saved pin & region overlays rendered strictly in percentage coordinates */}
            {annotations.map((ann, idx) => {
              if (ann.anchor.kind !== "image") return null;
              const isFocused = focusAnnotationId === ann.id;
              const isApproved = ann.status === "approved";
              const markerColor = isApproved
                ? "var(--image-marker-approved)"
                : "var(--image-marker-pending)";

              if (ann.anchor.pin) {
                return (
                  <div
                    key={ann.id}
                    data-annotation-id={ann.id}
                    className={`pin-marker iab-pin-marker ${isFocused ? "focused" : ""}`}
                    title={`#${idx + 1}: ${ann.comment}`}
                    style={{
                      position: "absolute",
                      left: `${ann.anchor.pin.x * 100}%`,
                      top: `${ann.anchor.pin.y * 100}%`,
                      transform: isFocused ? "translate(-50%, -50%) scale(1.18)" : "translate(-50%, -50%)",
                      width: 20,
                      height: 20,
                      borderRadius: "50%",
                      background: markerColor,
                      color: "var(--image-marker-ring)",
                      fontSize: 10,
                      fontWeight: "var(--weight-semibold)",
                      lineHeight: 1,
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "center",
                      boxShadow: "0 0 0 2px rgba(255,255,255,0.92)",
                      pointerEvents: "none",
                      zIndex: isFocused ? 4 : 2,
                    }}
                  >
                    {idx + 1}
                  </div>
                );
              }

              if (ann.anchor.rect) {
                return (
                  <div
                    key={ann.id}
                    data-annotation-id={ann.id}
                    className={`iab-rect-marker ${isFocused ? "focused" : ""}`}
                    title={`#${idx + 1}: ${ann.comment}`}
                    style={{
                      position: "absolute",
                      left: `${ann.anchor.rect.x * 100}%`,
                      top: `${ann.anchor.rect.y * 100}%`,
                      width: `${ann.anchor.rect.w * 100}%`,
                      height: `${ann.anchor.rect.h * 100}%`,
                      border: `2px solid ${markerColor}`,
                      borderRadius: 4,
                      background: isApproved
                        ? "var(--image-marker-approved-soft)"
                        : "var(--image-marker-pending-soft)",
                      pointerEvents: "none",
                      zIndex: isFocused ? 4 : 2,
                    }}
                  />
                );
              }
              return null;
            })}

            {/* Live drag-rectangle preview for Comment or Crop */}
            {draftRect && (
              <div
                className="iab-rect-draft"
                style={{
                  position: "absolute",
                  left: `${draftRect.x * 100}%`,
                  top: `${draftRect.y * 100}%`,
                  width: `${draftRect.w * 100}%`,
                  height: `${draftRect.h * 100}%`,
                  border: "2px dashed var(--accent-orange)",
                  borderRadius: 4,
                  background: "var(--accent-orange-soft)",
                  pointerEvents: "none",
                  zIndex: 5,
                }}
              />
            )}

            {/* Pending comment location marker */}
            {pendingComment?.pin && (
              <div
                style={{
                  position: "absolute",
                  left: `${pendingComment.pin.x * 100}%`,
                  top: `${pendingComment.pin.y * 100}%`,
                  transform: "translate(-50%, -50%)",
                  width: 14,
                  height: 14,
                  borderRadius: "50%",
                  background: "var(--accent-orange)",
                  border: "2px solid var(--image-marker-ring)",
                  boxShadow: "0 2px 6px rgba(0,0,0,0.28)",
                  pointerEvents: "none",
                  zIndex: 6,
                }}
              />
            )}
            {pendingComment?.rect && (
              <div
                style={{
                  position: "absolute",
                  left: `${pendingComment.rect.x * 100}%`,
                  top: `${pendingComment.rect.y * 100}%`,
                  width: `${pendingComment.rect.w * 100}%`,
                  height: `${pendingComment.rect.h * 100}%`,
                  border: "2px solid var(--accent-orange)",
                  borderRadius: 4,
                  background: "var(--image-marker-draft-soft)",
                  pointerEvents: "none",
                  zIndex: 6,
                }}
              />
            )}

            {/* Inline Comment → Chat Popover */}
            {pendingComment && (
              <div
                className="iab-image-comment-popover"
                role="dialog"
                aria-label="Comment on image to chat"
                onPointerDown={(e) => e.stopPropagation()}
                style={{
                  position: "absolute",
                  ...(pendingComment.anchorX > 0.55
                    ? { right: `${Math.min(72, Math.max(4, (1 - pendingComment.anchorX) * 100 - 20))}%` }
                    : { left: `${Math.min(64, Math.max(2, pendingComment.anchorX * 100 - 20))}%` }),
                  ...(pendingComment.anchorY > 0.6
                    ? { bottom: `${Math.min(80, Math.max(2, (1 - pendingComment.anchorY) * 100 + 2))}%` }
                    : { top: `${Math.min(78, Math.max(2, pendingComment.anchorY * 100 + 2))}%` }),
                  width: 268,
                  maxWidth: "calc(100% - 16px)",
                  maxHeight: "calc(100% - 16px)",
                  overflowY: "auto",
                  background: "var(--bg-elevated, var(--bg-canvas))",
                  border: "1px solid var(--border-strong)",
                  borderRadius: "var(--radius-lg)",
                  boxShadow: "var(--shadow-modal)",
                  padding: 9,
                  zIndex: 20,
                  display: "flex",
                  flexDirection: "column",
                  gap: 7,
                  lineHeight: 1.35,
                }}
              >
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    fontSize: "var(--text-2xs)",
                    fontWeight: "var(--weight-semibold)",
                    color: "var(--ink-primary)",
                  }}
                >
                  <span>Comment → Chat</span>
                  <button
                    type="button"
                    className="btn xs ghost"
                    aria-label="Cancel comment"
                    onClick={() => {
                      setPendingComment(null);
                      setCommentText("");
                    }}
                  >
                    <X size={11} strokeWidth={1.7} />
                  </button>
                </div>
                <input
                  ref={commentInputRef}
                  type="text"
                  placeholder="Describe what to change here..."
                  value={commentText}
                  onChange={(e) => setCommentText(e.target.value)}
                  onKeyDown={(e) => {
                    if ((!destinations || destinations.length === 1) && e.key === "Enter" && !e.nativeEvent.isComposing) {
                      e.preventDefault();
                      void submitCommentPopover(destinations?.length === 1 ? destinations[0]?.key : undefined);
                    } else if (e.key === "Escape") {
                      e.preventDefault();
                      setPendingComment(null);
                    }
                  }}
                  style={{
                    width: "100%",
                    padding: "6px 8px",
                    borderRadius: "var(--radius-sm)",
                    border: "1px solid var(--border-hairline)",
                    background: "var(--bg-surface)",
                    color: "var(--ink-primary)",
                    fontSize: "var(--text-xs)",
                    outline: "none",
                  }}
                />
                <div style={{ display: "flex", justifyContent: "flex-end", gap: 6 }}>
                  <AttachmentActions destinations={destinations} disabled={addingAttachment || !commentText.trim()} onAdd={(key) => void submitCommentPopover(key)} />
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Floating Bottom Micro-Toolbar */}
      {!loadError && (
        <div
          className="iab-image-toolbar"
          role="toolbar"
          aria-label="Image annotation and edit tools"
        >
          <span className="iab-image-toolbar-hint" title="Drag on the image to select a region and comment in chat">
            <MessageSquare size={12} strokeWidth={1.7} aria-hidden="true" />
            Drag to Comment
          </span>
          <AttachmentActions destinations={destinations} disabled={addingAttachment} onAdd={(key) => void handleAddSnapshotToChat(key)} />
        </div>
      )}
    </div>
  );
}
