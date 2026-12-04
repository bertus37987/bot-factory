import type {
  AnnotationAnchor,
  AnnotationRecord,
  ElementGroundedEdit,
  PreviewSessionStatus,
  PreviewVerificationGateResult,
  ProjectRecord,
  VisualQaAssertion,
  VisualQaReport,
  WebAnchor,
} from "@bot-factory/shared";
import {
  AlertTriangle,
  CheckCircle2,
  Crosshair,
  Eye,
  GitMerge,
  Globe,
  Monitor,
  MousePointerClick,
  Play,
  Radio,
  RefreshCw,
  RotateCcw,
  Sliders,
  Smartphone,
  Square,
  Terminal,
  Wrench,
  XCircle,
} from "lucide-react";
import {
  type JSX,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type WheelEvent as ReactWheelEvent,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { AttachmentActions, AttachmentDestinations } from "../browser/AttachmentActions";
import type { BrowserRpcCommandInput, ComposerAttachment } from "../browser/types";
import { WebViewer } from "../browser/WebViewer";

export type PreviewMode = "stream" | "embed";
export type PreviewViewportPreset = "desktop" | "mobile";
export type StreamInteractMode = "inspect" | "interact";

export interface WhatIfOverridesState {
  padding: string;
  gap: string;
  fontSize: string;
  borderRadius: string;
  opacity: string;
  color: string;
  background: string;
}

const EMPTY_WHATIF: WhatIfOverridesState = {
  padding: "",
  gap: "",
  fontSize: "",
  borderRadius: "",
  opacity: "",
  color: "",
  background: "",
};

const VIEWPORT_DIMS: Record<PreviewViewportPreset, { width: number; height: number; label: string }> = {
  desktop: { width: 1280, height: 800, label: "1280×800" },
  mobile: { width: 390, height: 844, label: "390×844" },
};

export interface VisualEditDrawerProps {
  projectId: string | null;
  project?: ProjectRecord | null;
  url: string;
  annotations?: AnnotationRecord[];
  activeAgentId?: string | null;
  onImportToChat?: (attachment: ComposerAttachment, destinationKey?: string) => boolean;
  onCreateAnnotation?: (params: {
    anchor: AnnotationAnchor;
    comment: string;
    snapshotDataUrl?: string;
    requestFixNow: boolean;
  }) => Promise<void>;
  onSendCommand?: <T = unknown>(payload: BrowserRpcCommandInput) => Promise<T>;
  onApproveAndMerge?: (projectId: string) => void;
}

function stripLineCol(sourceLocation: string): string {
  return sourceLocation.replace(/:\d+(?::\d+)?$/, "");
}

function formatMsTimestamp(tsMs: number, baseMs?: number): string {
  if (baseMs && tsMs >= baseMs && tsMs - baseMs < 3600_000) {
    const delta = Math.max(0, Math.round(tsMs - baseMs));
    return `+${delta}ms`;
  }
  if (tsMs > 1_000_000_000_000) {
    const d = new Date(tsMs);
    const pad = (n: number, len = 2) => String(n).padStart(len, "0");
    return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
  }
  return `+${Math.max(0, Math.round(tsMs))}ms`;
}

function parsePixelValue(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number.parseFloat(raw);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function parseOpacityValue(raw: string | undefined): number {
  if (!raw) return 1;
  const parsed = Number.parseFloat(raw);
  if (!Number.isFinite(parsed)) return 1;
  return Math.max(0, Math.min(1, parsed));
}

function readCssToken(name: string): string {
  if (typeof document === "undefined") return "";
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

function toHexColorOrFallback(raw: string | undefined, fallback: string): string {
  if (!raw) return fallback;
  const trimmed = raw.trim();
  if (/^#[0-9a-fA-F]{6}$/.test(trimmed)) return trimmed;
  const rgb = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/.exec(trimmed);
  if (rgb) {
    const hex = [rgb[1], rgb[2], rgb[3]]
      .map((n) => Math.max(0, Math.min(255, Number(n))).toString(16).padStart(2, "0"))
      .join("");
    return `#${hex}`;
  }
  return fallback;
}

function buildCompactOverrides(state: WhatIfOverridesState): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(state)) {
    const trimmed = v.trim();
    if (trimmed) out[k] = trimmed;
  }
  return out;
}

function normalizeStatusPayload(raw: unknown): PreviewSessionStatus | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const candidate =
    obj.status && typeof obj.status === "object"
      ? (obj.status as Record<string, unknown>)
      : obj;
  if (typeof candidate.projectId === "string" && typeof candidate.running === "boolean") {
    return candidate as unknown as PreviewSessionStatus;
  }
  return null;
}

function normalizeQaReportPayload(raw: unknown): VisualQaReport | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const candidate =
    obj.report && typeof obj.report === "object"
      ? (obj.report as Record<string, unknown>)
      : obj;
  if (Array.isArray(candidate.assertions) && typeof candidate.passed === "boolean") {
    return candidate as unknown as VisualQaReport;
  }
  return null;
}

function normalizeEditPayload(raw: unknown): ElementGroundedEdit | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const candidate =
    obj.edit && typeof obj.edit === "object"
      ? (obj.edit as Record<string, unknown>)
      : obj;
  if (typeof candidate.selector === "string" && candidate.rect && typeof candidate.rect === "object") {
    return candidate as unknown as ElementGroundedEdit;
  }
  return null;
}

function normalizeGatesPayload(raw: unknown): PreviewVerificationGateResult[] {
  if (Array.isArray(raw)) {
    return raw as PreviewVerificationGateResult[];
  }
  if (!raw || typeof raw !== "object") return [];
  const obj = raw as Record<string, unknown>;
  if (Array.isArray(obj.gates)) return obj.gates as PreviewVerificationGateResult[];
  if (Array.isArray(obj.results)) return obj.results as PreviewVerificationGateResult[];
  if (Array.isArray(obj.verificationGates)) {
    return obj.verificationGates as PreviewVerificationGateResult[];
  }
  return [];
}

export function VisualEditDrawer({
  projectId,
  url,
  annotations = [],
  activeAgentId = null,
  onImportToChat,
  onCreateAnnotation,
  onSendCommand,
  onApproveAndMerge,
}: VisualEditDrawerProps): JSX.Element {
  const destinations = useContext(AttachmentDestinations);

  const [mode, setMode] = useState<PreviewMode>("stream");
  const [viewport, setViewport] = useState<PreviewViewportPreset>("desktop");
  const [interactMode, setInteractMode] = useState<StreamInteractMode>("inspect");

  const [sessionStatus, setSessionStatus] = useState<PreviewSessionStatus | null>(null);
  const [previewBusy, setPreviewBusy] = useState(false);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [statusNotice, setStatusNotice] = useState<string | null>(null);

  const [wsConnected, setWsConnected] = useState(false);
  const [frameCount, setFrameCount] = useState(0);
  const [hasStreamFrame, setHasStreamFrame] = useState(false);
  const [cursorPill, setCursorPill] = useState<string>("idle");

  const [selectorQuery, setSelectorQuery] = useState("");
  const [inspectBusy, setInspectBusy] = useState(false);
  const [inspectedEdit, setInspectedEdit] = useState<ElementGroundedEdit | null>(null);
  const [pinComment, setPinComment] = useState("");
  const [fixNowBusy, setFixNowBusy] = useState(false);

  const [whatIf, setWhatIf] = useState<WhatIfOverridesState>(EMPTY_WHATIF);
  const [applyBusy, setApplyBusy] = useState(false);
  const [verificationGates, setVerificationGates] = useState<PreviewVerificationGateResult[]>([]);

  const [qaBusy, setQaBusy] = useState(false);
  const [qaReport, setQaReport] = useState<VisualQaReport | null>(null);
  const [selectedAssertionId, setSelectedAssertionId] = useState<string | null>(null);

  const [logsOpen, setLogsOpen] = useState(false);
  const [logsLines, setLogsLines] = useState<string[]>([]);
  const [logsCursor, setLogsCursor] = useState(0);

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const lastMoveSentRef = useRef(0);
  const lastFrameDataUrlRef = useRef<string | undefined>(undefined);

  const viewportDims = VIEWPORT_DIMS[viewport];
  const effectiveUrl = sessionStatus?.running && sessionStatus.url ? sessionStatus.url : url;
  const proxyUrl =
    projectId && sessionStatus?.running
      ? `/api/projects/${encodeURIComponent(projectId)}/preview/proxy/`
      : null;

  const webAnnotations = useMemo(
    () => annotations.filter((ann) => ann.anchor.kind === "web"),
    [annotations],
  );

  // Hydrate preview session status when project changes
  const refreshStatus = useCallback(async () => {
    if (!projectId) {
      setSessionStatus(null);
      return;
    }
    try {
      const res = await fetch(`/api/projects/${encodeURIComponent(projectId)}/preview/status`, {
        cache: "no-store",
      });
      if (!res.ok) return;
      const json = (await res.json()) as unknown;
      const parsed = normalizeStatusPayload(json);
      if (parsed) setSessionStatus(parsed);
    } catch {
      // Ignore transient status fetch failure when daemon is restarting.
    }
  }, [projectId]);

  useEffect(() => {
    void refreshStatus();
  }, [refreshStatus]);

  // Draw a base64 or data URL image onto the Streamed-CDP canvas
  const drawFrameToCanvas = useCallback(
    (rawImage: string) => {
      const dataUrl = rawImage.startsWith("data:") ? rawImage : `data:image/jpeg;base64,${rawImage}`;
      lastFrameDataUrlRef.current = dataUrl;
      const canvas = canvasRef.current;
      if (!canvas) return;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;

      const img = new Image();
      img.onload = () => {
        if (canvas.width !== viewportDims.width || canvas.height !== viewportDims.height) {
          canvas.width = viewportDims.width;
          canvas.height = viewportDims.height;
        }
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        setHasStreamFrame(true);
      };
      img.src = dataUrl;
    },
    [viewportDims.height, viewportDims.width],
  );

  // Authenticated Streamed-CDP WebSocket (/ws/preview/:projectId)
  useEffect(() => {
    if (mode !== "stream" || !projectId) {
      wsRef.current?.close();
      wsRef.current = null;
      setWsConnected(false);
      return;
    }

    let closed = false;
    const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
    const wsUrl = `${proto}//${window.location.host}/ws/preview/${encodeURIComponent(projectId)}`;
    const ws = new WebSocket(wsUrl);
    wsRef.current = ws;

    ws.onopen = () => {
      if (closed || wsRef.current !== ws) {
        ws.close();
        return;
      }
      setWsConnected(true);
      setStatusError(null);
      setCursorPill(`stream · ${viewportDims.label}`);
      ws.send(
        JSON.stringify({
          type: "viewport",
          width: viewportDims.width,
          height: viewportDims.height,
          url: effectiveUrl,
        }),
      );
    };

    ws.onmessage = (ev) => {
      if (closed || wsRef.current !== ws) return;
      if (ev.data instanceof Blob) {
        void ev.data.arrayBuffer().then((buf) => {
          const bytes = new Uint8Array(buf);
          let binary = "";
          for (const b of bytes) binary += String.fromCharCode(b);
          drawFrameToCanvas(`data:image/jpeg;base64,${btoa(binary)}`);
          setFrameCount((n) => n + 1);
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: "ack", timestamp: Date.now() }));
          }
        });
        return;
      }

      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(String(ev.data)) as Record<string, unknown>;
      } catch {
        return;
      }

      const msgType = String(msg.type ?? msg.kind ?? "");
      if (msgType === "frame") {
        const frameData =
          typeof msg.dataUrl === "string"
            ? msg.dataUrl
            : typeof msg.data === "string"
              ? msg.data
              : typeof msg.image === "string"
                ? msg.image
                : null;
        if (frameData) {
          drawFrameToCanvas(frameData);
          setFrameCount((n) => n + 1);
        }
        if (typeof msg.cursorAction === "string" && msg.cursorAction) {
          setCursorPill(msg.cursorAction);
        }
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(
            JSON.stringify({
              type: "ack",
              seq: msg.seq,
              frameId: msg.frameId,
              timestamp: Date.now(),
            }),
          );
        }
      } else if (msgType === "inspect" || msgType === "inspect_result") {
        const edit = normalizeEditPayload(msg);
        if (edit) {
          setInspectedEdit(edit);
          setCursorPill(`inspected · ${edit.selector}`);
        }
      } else if (msgType === "cursor" || msgType === "action") {
        const label =
          typeof msg.label === "string"
            ? msg.label
            : typeof msg.action === "string"
              ? msg.action
              : null;
        if (label) setCursorPill(label);
      } else if (msgType === "whatif" || msgType === "whatif_ack") {
        setCursorPill("whatif · 0ms applied");
      } else if (msgType === "status") {
        const parsed = normalizeStatusPayload(msg);
        if (parsed) setSessionStatus(parsed);
      } else if (msgType === "error" && typeof msg.error === "string") {
        setStatusError(msg.error);
      }
    };

    ws.onerror = () => {
      if (closed || wsRef.current !== ws) return;
      setWsConnected(false);
    };

    ws.onclose = () => {
      if (wsRef.current === ws) {
        wsRef.current = null;
      }
      setWsConnected(false);
    };

    return () => {
      closed = true;
      ws.close();
      if (wsRef.current === ws) {
        wsRef.current = null;
      }
    };
  }, [drawFrameToCanvas, effectiveUrl, mode, projectId, viewportDims.height, viewportDims.label, viewportDims.width]);

  // Sync viewport change over already-open WS
  useEffect(() => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(
        JSON.stringify({
          type: "viewport",
          width: viewportDims.width,
          height: viewportDims.height,
          url: effectiveUrl,
        }),
      );
      setCursorPill(`viewport · ${viewportDims.label}`);
    }
  }, [effectiveUrl, viewportDims.height, viewportDims.label, viewportDims.width]);

  // Poll preview logs when logs drawer is open
  const fetchLogs = useCallback(async () => {
    if (!projectId) return;
    try {
      const res = await fetch(
        `/api/projects/${encodeURIComponent(projectId)}/preview/logs?cursor=${logsCursor}`,
        { cache: "no-store" },
      );
      if (!res.ok) return;
      const json = (await res.json()) as {
        logs?: string[];
        lines?: string[];
        cursor?: number;
        nextCursor?: number;
      };
      const incoming = json.logs ?? json.lines ?? [];
      if (incoming.length > 0) {
        setLogsLines((prev) => [...prev, ...incoming].slice(-400));
      }
      const next = json.nextCursor ?? json.cursor;
      if (typeof next === "number" && next >= logsCursor) {
        setLogsCursor(next);
      }
    } catch {
      // Ignore transient log polling failure.
    }
  }, [logsCursor, projectId]);

  useEffect(() => {
    if (!logsOpen || !projectId) return;
    void fetchLogs();
    const timer = setInterval(() => {
      void fetchLogs();
    }, 2500);
    return () => clearInterval(timer);
  }, [fetchLogs, logsOpen, projectId]);

  const handleStartPreview = useCallback(async () => {
    if (!projectId || previewBusy) return;
    setPreviewBusy(true);
    setStatusError(null);
    setStatusNotice(null);
    try {
      if (onSendCommand) {
        const res = await onSendCommand<unknown>({
          type: "preview.start",
          projectId,
          url: url.startsWith("http") ? url : undefined,
          mode,
        });
        const parsed = normalizeStatusPayload(res);
        if (parsed) setSessionStatus(parsed);
        setStatusNotice("Preview server started");
        setCursorPill("preview · live");
      }
      await refreshStatus();
    } catch (err) {
      setStatusError(err instanceof Error ? err.message : String(err));
    } finally {
      setPreviewBusy(false);
    }
  }, [mode, onSendCommand, previewBusy, projectId, refreshStatus, url]);

  const handleStopPreview = useCallback(async () => {
    if (!projectId || previewBusy) return;
    setPreviewBusy(true);
    setStatusError(null);
    setStatusNotice(null);
    try {
      if (onSendCommand) {
        const res = await onSendCommand<unknown>({
          type: "preview.stop",
          projectId,
          sessionId: sessionStatus?.sessionId,
        });
        const parsed = normalizeStatusPayload(res);
        if (parsed) setSessionStatus(parsed);
        else setSessionStatus((prev) => (prev ? { ...prev, running: false, pid: null } : null));
        setStatusNotice("Preview server stopped");
        setCursorPill("preview · stopped");
      }
      await refreshStatus();
    } catch (err) {
      setStatusError(err instanceof Error ? err.message : String(err));
    } finally {
      setPreviewBusy(false);
    }
  }, [onSendCommand, previewBusy, projectId, refreshStatus, sessionStatus?.sessionId]);

  const inspectElement = useCallback(
    async (opts: { x: number; y: number; selector?: string }) => {
      if (!projectId || inspectBusy) return;
      setInspectBusy(true);
      setStatusError(null);
      setCursorPill(opts.selector ? `inspect · ${opts.selector}` : `inspect · ${opts.x},${opts.y}`);

      const ws = wsRef.current;
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(
          JSON.stringify({
            type: "inspect",
            x: opts.x,
            y: opts.y,
            viewport: { width: viewportDims.width, height: viewportDims.height },
            ...(opts.selector ? { selector: opts.selector } : {}),
          }),
        );
      }

      try {
        const res = await fetch(`/api/projects/${encodeURIComponent(projectId)}/preview/inspect`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            url: effectiveUrl,
            x: opts.x,
            y: opts.y,
            viewport: { width: viewportDims.width, height: viewportDims.height },
            ...(opts.selector ? { selector: opts.selector } : {}),
          }),
        });
        if (!res.ok) {
          const body = (await res.json().catch(() => ({}))) as { error?: string };
          throw new Error(body.error ?? `Inspect failed (${res.status})`);
        }
        const json = (await res.json()) as unknown;
        const edit = normalizeEditPayload(json);
        if (edit) {
          setInspectedEdit(edit);
          setVerificationGates([]);
          setWhatIf({
            padding: edit.whatIfOverrides?.padding ?? "",
            gap: edit.whatIfOverrides?.gap ?? "",
            fontSize: edit.whatIfOverrides?.fontSize ?? "",
            borderRadius: edit.whatIfOverrides?.borderRadius ?? "",
            opacity: edit.whatIfOverrides?.opacity ?? "",
            color: edit.whatIfOverrides?.color ?? "",
            background: edit.whatIfOverrides?.background ?? "",
          });
          setCursorPill(`pinned · ${edit.selector}`);
        }
      } catch (err) {
        setStatusError(err instanceof Error ? err.message : String(err));
      } finally {
        setInspectBusy(false);
      }
    },
    [effectiveUrl, inspectBusy, projectId, viewportDims.height, viewportDims.width],
  );

  const handleRunVisualQa = useCallback(async () => {
    if (!projectId || qaBusy) return;
    setQaBusy(true);
    setStatusError(null);
    setStatusNotice(null);
    setCursorPill("qa · running desktop + mobile");
    try {
      const res = await fetch(`/api/projects/${encodeURIComponent(projectId)}/preview/visual-qa`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          url: effectiveUrl,
          viewports: ["desktop", "mobile"],
        }),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(body.error ?? `Visual QA failed (${res.status})`);
      }
      const json = (await res.json()) as unknown;
      const report = normalizeQaReportPayload(json);
      if (report) {
        setQaReport(report);
        setSelectedAssertionId(report.assertions[0]?.id ?? null);
        setCursorPill(report.passed ? "qa · passed" : "qa · assertions failed");
      }
    } catch (err) {
      setStatusError(err instanceof Error ? err.message : String(err));
    } finally {
      setQaBusy(false);
    }
  }, [effectiveUrl, projectId, qaBusy]);

  const pushWhatIfOverrides = useCallback(
    (nextState: WhatIfOverridesState, changedProp?: string) => {
      setWhatIf(nextState);
      const overrides = buildCompactOverrides(nextState);
      const targetSelector = inspectedEdit?.selector || selectorQuery.trim() || "body";
      const ws = wsRef.current;
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(
          JSON.stringify({
            type: "whatif",
            selector: targetSelector,
            overrides,
          }),
        );
      }
      setCursorPill(changedProp ? `whatif 0ms · ${changedProp}` : "whatif · reset");
    },
    [inspectedEdit?.selector, selectorQuery],
  );

  const handleApplyToWorktree = useCallback(async () => {
    if (!projectId || applyBusy) return;
    const overrides = buildCompactOverrides(whatIf);
    const editPayload: ElementGroundedEdit = inspectedEdit
      ? { ...inspectedEdit, whatIfOverrides: overrides }
      : {
          selector: selectorQuery.trim() || "body",
          tagName: "div",
          computedStyles: {},
          rect: { x: 0, y: 0, w: viewportDims.width, h: viewportDims.height },
          whatIfOverrides: overrides,
        };

    setApplyBusy(true);
    setStatusError(null);
    setStatusNotice(null);
    setCursorPill("worktree · applying & verifying");
    try {
      const res = await fetch(`/api/projects/${encodeURIComponent(projectId)}/preview/whatif-apply`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          edit: editPayload,
          ...(pinComment.trim() ? { instruction: pinComment.trim() } : {}),
          ...(activeAgentId ? { agentId: activeAgentId } : {}),
        }),
      });
      const json = (await res.json().catch(() => ({}))) as unknown;
      if (!res.ok) {
        const errBody = json as { error?: string };
        throw new Error(errBody.error ?? `Apply to worktree failed (${res.status})`);
      }
      const gates = normalizeGatesPayload(json);
      setVerificationGates(gates);
      const allPassed = gates.length > 0 && gates.every((g) => g.passed);
      setStatusNotice(
        allPassed
          ? `Applied to worktree (${gates.length}/7 gates passed)`
          : `Worktree verification finished (${gates.filter((g) => g.passed).length}/${gates.length} passed)`,
      );
      setCursorPill(allPassed ? "gates · 7/7 pass" : "gates · review needed");
    } catch (err) {
      setStatusError(err instanceof Error ? err.message : String(err));
    } finally {
      setApplyBusy(false);
    }
  }, [
    activeAgentId,
    applyBusy,
    inspectedEdit,
    pinComment,
    projectId,
    selectorQuery,
    viewportDims.height,
    viewportDims.width,
    whatIf,
  ]);

  const buildWebAnchor = useCallback(
    (edit: ElementGroundedEdit | null): WebAnchor => ({
      kind: "web",
      filePath: edit?.sourceLocation ? stripLineCol(edit.sourceLocation) : "web://preview",
      url: effectiveUrl,
      viewport: { width: viewportDims.width, height: viewportDims.height },
      ...(edit?.rect ? { rect: edit.rect } : {}),
      ...(edit?.selector ? { selector: edit.selector } : {}),
      ...(edit?.sourceLocation ? { sourceLocation: edit.sourceLocation } : {}),
    }),
    [effectiveUrl, viewportDims.height, viewportDims.width],
  );

  const handleFixNow = useCallback(
    async (customComment?: string) => {
      if (!onCreateAnnotation || fixNowBusy) return;
      const comment =
        customComment?.trim() ||
        pinComment.trim() ||
        (inspectedEdit
          ? `Fix ${inspectedEdit.selector}${inspectedEdit.sourceLocation ? ` (${inspectedEdit.sourceLocation})` : ""}`
          : `Fix visual issue on ${effectiveUrl}`);
      setFixNowBusy(true);
      setStatusError(null);
      try {
        await onCreateAnnotation({
          anchor: buildWebAnchor(inspectedEdit),
          comment,
          snapshotDataUrl: inspectedEdit?.cropDataUrl ?? lastFrameDataUrlRef.current,
          requestFixNow: true,
        });
        setStatusNotice("Dispatched Fix Now annotation");
        setPinComment("");
      } catch (err) {
        setStatusError(err instanceof Error ? err.message : String(err));
      } finally {
        setFixNowBusy(false);
      }
    },
    [buildWebAnchor, effectiveUrl, fixNowBusy, inspectedEdit, onCreateAnnotation, pinComment],
  );

  const handleAddToDraft = useCallback(
    (destinationKey?: string) => {
      if (!onImportToChat) return;
      const overrides = buildCompactOverrides(whatIf);
      const label =
        inspectedEdit?.sourceLocation ||
        inspectedEdit?.selector ||
        effectiveUrl.replace(/^https?:\/\//i, "");
      const filePath = inspectedEdit?.sourceLocation
        ? stripLineCol(inspectedEdit.sourceLocation)
        : "web://preview";
      const attachment: ComposerAttachment = {
        id: `web_${Date.now().toString(36)}`,
        kind: "web_comment",
        filePath,
        label,
        comment:
          pinComment.trim() ||
          (inspectedEdit ? `Review ${inspectedEdit.selector}` : `Preview note on ${effectiveUrl}`),
        thumbnailDataUrl: inspectedEdit?.cropDataUrl ?? lastFrameDataUrlRef.current,
        region: inspectedEdit?.rect,
        url: effectiveUrl,
        selector: inspectedEdit?.selector,
        sourceLocation: inspectedEdit?.sourceLocation,
        whatIfOverrides: Object.keys(overrides).length > 0 ? overrides : undefined,
      };
      const ok = onImportToChat(attachment, destinationKey);
      if (ok) {
        setStatusNotice("Added web pin to composer draft");
        setPinComment("");
      }
    },
    [effectiveUrl, inspectedEdit, onImportToChat, pinComment, whatIf],
  );

  // Canvas coordinate & input forwarding helpers
  const canvasCoordsFromEvent = (clientX: number, clientY: number) => {
    const canvas = canvasRef.current;
    if (!canvas) return { x: 0, y: 0 };
    const rect = canvas.getBoundingClientRect();
    const relX = rect.width > 0 ? Math.max(0, Math.min(1, (clientX - rect.left) / rect.width)) : 0;
    const relY = rect.height > 0 ? Math.max(0, Math.min(1, (clientY - rect.top) / rect.height)) : 0;
    return {
      x: Math.round(relX * viewportDims.width),
      y: Math.round(relY * viewportDims.height),
    };
  };

  const handleCanvasPointerMove = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    const pt = canvasCoordsFromEvent(e.clientX, e.clientY);
    setCursorPill(`${interactMode} · ${pt.x},${pt.y}`);
    if (interactMode !== "interact") return;
    const now = performance.now();
    if (now - lastMoveSentRef.current < 32) return;
    lastMoveSentRef.current = now;
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: "mouse", action: "move", x: pt.x, y: pt.y }));
    }
  };

  const handleCanvasClick = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    const pt = canvasCoordsFromEvent(e.clientX, e.clientY);
    if (interactMode === "inspect" || e.altKey) {
      void inspectElement({ x: pt.x, y: pt.y });
      return;
    }
    setCursorPill(`click · ${pt.x},${pt.y}`);
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: "mouse", action: "click", x: pt.x, y: pt.y, button: "left" }));
    }
  };

  const handleCanvasWheel = (e: ReactWheelEvent<HTMLCanvasElement>) => {
    if (interactMode !== "interact") return;
    const pt = canvasCoordsFromEvent(e.clientX, e.clientY);
    setCursorPill(`wheel · Δ${Math.round(e.deltaY)}`);
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(
        JSON.stringify({
          type: "wheel",
          x: pt.x,
          y: pt.y,
          deltaX: Math.round(e.deltaX),
          deltaY: Math.round(e.deltaY),
        }),
      );
    }
  };

  const handleCanvasKeyDown = (e: ReactKeyboardEvent<HTMLCanvasElement>) => {
    if (interactMode !== "interact") return;
    setCursorPill(`key · ${e.key}`);
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(
        JSON.stringify({
          type: "key",
          action: "down",
          key: e.key,
          code: e.code,
        }),
      );
    }
  };

  const selectedAssertion: VisualQaAssertion | null = useMemo(() => {
    if (!qaReport || qaReport.assertions.length === 0) return null;
    return (
      qaReport.assertions.find((a) => a.id === selectedAssertionId) ?? qaReport.assertions[0] ?? null
    );
  }, [qaReport, selectedAssertionId]);

  const activeAssertionScreenshot = useMemo(() => {
    if (!qaReport || !selectedAssertion) return null;
    const exact = selectedAssertion.screenshotPath
      ? qaReport.screenshots.find((s) => s.path === selectedAssertion.screenshotPath)
      : undefined;
    return (
      exact ??
      qaReport.screenshots.find((s) => s.viewport === selectedAssertion.viewport) ??
      qaReport.screenshots[0] ??
      null
    );
  }, [qaReport, selectedAssertion]);

  const screenshotSrc = useMemo(() => {
    if (!activeAssertionScreenshot) return null;
    if (activeAssertionScreenshot.dataUrl) return activeAssertionScreenshot.dataUrl;
    if (projectId && activeAssertionScreenshot.path) {
      return `/api/projects/${encodeURIComponent(projectId)}/artifact?path=${encodeURIComponent(activeAssertionScreenshot.path)}`;
    }
    return null;
  }, [activeAssertionScreenshot, projectId]);

  const activeOverridesMap = buildCompactOverrides(whatIf);
  const failedGatesCount = verificationGates.filter((g) => !g.passed).length;

  return (
    <div className="ved-root" data-testid="visual-edit-drawer">
      {/* Top Control Strip */}
      <div className="ved-toolbar" role="toolbar" aria-label="Visual preview controls">
        <div className="ved-seg" role="tablist" aria-label="Preview transport mode">
          <button
            type="button"
            role="tab"
            aria-selected={mode === "stream"}
            data-testid="ved-mode-stream"
            className={`ved-seg-btn ${mode === "stream" ? "active" : ""}`}
            onClick={() => setMode("stream")}
          >
            <Radio size={12} />
            <span>Stream</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === "embed"}
            data-testid="ved-mode-embed"
            className={`ved-seg-btn ${mode === "embed" ? "active" : ""}`}
            onClick={() => setMode("embed")}
          >
            <Globe size={12} />
            <span>Embed</span>
          </button>
        </div>

        <fieldset className="ved-seg" aria-label="Viewport preset">
          <button
            type="button"
            data-testid="ved-vp-desktop"
            className={`ved-seg-btn ${viewport === "desktop" ? "active" : ""}`}
            onClick={() => setViewport("desktop")}
            title="Desktop 1280×800"
          >
            <Monitor size={12} />
            <span>1280×800</span>
          </button>
          <button
            type="button"
            data-testid="ved-vp-mobile"
            className={`ved-seg-btn ${viewport === "mobile" ? "active" : ""}`}
            onClick={() => setViewport("mobile")}
            title="Mobile 390×844"
          >
            <Smartphone size={12} />
            <span>390×844</span>
          </button>
        </fieldset>

        <div className="ved-control-group">
          {sessionStatus?.running ? (
            <button
              type="button"
              data-testid="ved-stop-preview-btn"
              className="btn xs danger"
              disabled={!projectId || previewBusy}
              onClick={() => void handleStopPreview()}
            >
              <Square size={11} />
              <span>Stop Preview</span>
            </button>
          ) : (
            <button
              type="button"
              data-testid="ved-start-preview-btn"
              className="btn xs primary"
              disabled={!projectId || previewBusy}
              onClick={() => void handleStartPreview()}
            >
              <Play size={11} />
              <span>{previewBusy ? "Starting..." : "Start Preview"}</span>
            </button>
          )}

          <button
            type="button"
            data-testid="ved-run-qa-btn"
            className="btn xs"
            disabled={!projectId || qaBusy}
            onClick={() => void handleRunVisualQa()}
          >
            <Eye size={12} />
            <span>{qaBusy ? "Running QA..." : "Run Visual QA"}</span>
          </button>

          <button
            type="button"
            className={`btn xs ghost ${logsOpen ? "active" : ""}`}
            disabled={!projectId}
            onClick={() => setLogsOpen((o) => !o)}
            title="Toggle preview server logs"
          >
            <Terminal size={12} />
            <span>Logs</span>
          </button>
        </div>

        <div className="ved-cursor-pill" data-testid="ved-cursor-pill" title="Live CDP cursor & action telemetry">
          <span className={`ved-dot ${wsConnected || sessionStatus?.running ? "live" : ""}`} />
          <span>{cursorPill}</span>
          {frameCount > 0 && <span className="ved-dim">· {frameCount}f</span>}
        </div>
      </div>

      {(statusError || statusNotice) && (
        <div
          className={`ved-banner ${statusError ? "error" : "info"}`}
          role={statusError ? "alert" : "status"}
        >
          <span>{statusError ?? statusNotice}</span>
          <button
            type="button"
            className="btn xs ghost"
            onClick={() => {
              setStatusError(null);
              setStatusNotice(null);
            }}
          >
            Dismiss
          </button>
        </div>
      )}

      {/* Main Split: Live Viewport Stage + Visual Edit Workbench */}
      <div className="ved-layout">
        {/* Viewport Stage */}
        <section className="ved-stage" aria-label="Preview viewport">
          <div className="ved-stage-subbar">
            {mode === "stream" && (
              <fieldset className="ved-seg" aria-label="Canvas pointer mode">
                <button
                  type="button"
                  className={`ved-seg-btn ${interactMode === "inspect" ? "active" : ""}`}
                  onClick={() => setInteractMode("inspect")}
                >
                  <Crosshair size={11} />
                  <span>Inspect</span>
                </button>
                <button
                  type="button"
                  className={`ved-seg-btn ${interactMode === "interact" ? "active" : ""}`}
                  onClick={() => setInteractMode("interact")}
                >
                  <MousePointerClick size={11} />
                  <span>Interact</span>
                </button>
              </fieldset>
            )}

            <form
              className="ved-selector-form"
              onSubmit={(e) => {
                e.preventDefault();
                void inspectElement({
                  x: Math.round(viewportDims.width / 2),
                  y: Math.round(viewportDims.height / 2),
                  selector: selectorQuery.trim() || undefined,
                });
              }}
            >
              <input
                type="text"
                data-testid="ved-selector-input"
                aria-label="CSS selector to inspect"
                placeholder="Selector (.hero-cta)"
                value={selectorQuery}
                onChange={(e) => setSelectorQuery(e.target.value)}
                className="ved-mono-input"
              />
              <button
                type="submit"
                data-testid="ved-selector-inspect-btn"
                className="btn xs"
                disabled={!projectId || inspectBusy}
              >
                <Crosshair size={11} />
                <span>{inspectBusy ? "..." : "Inspect"}</span>
              </button>
            </form>

            <span className="ved-meta-mono">
              {sessionStatus?.pid ? `PID ${sessionStatus.pid}` : "IDLE"} · {viewportDims.label}
            </span>
          </div>

          <div className="ved-viewport-wrap">
            {mode === "stream" ? (
              <div
                className={`ved-canvas-frame ${viewport === "mobile" ? "is-mobile" : ""}`}
                style={{ aspectRatio: `${viewportDims.width} / ${viewportDims.height}` }}
              >
                <canvas
                  ref={canvasRef}
                  data-testid="ved-stream-canvas"
                  width={viewportDims.width}
                  height={viewportDims.height}
                  tabIndex={0}
                  aria-label="Streamed CDP preview viewport"
                  className={`ved-stream-canvas ${interactMode === "inspect" ? "is-inspect" : ""}`}
                  onPointerMove={handleCanvasPointerMove}
                  onClick={handleCanvasClick}
                  onWheel={handleCanvasWheel}
                  onKeyDown={handleCanvasKeyDown}
                />
                {!hasStreamFrame && (
                  <div className="ved-stream-empty">
                    <span className="ved-eyebrow">Streamed-CDP Viewport</span>
                    <span className="ved-meta-mono">{effectiveUrl}</span>
                    <span className="ved-stream-hint">
                      {wsConnected
                        ? "Connected to /ws/preview — click canvas or Inspect selector to capture element."
                        : "Start Preview to stream live Chromium frames, or inspect a selector directly."}
                    </span>
                  </div>
                )}
                {inspectedEdit && (
                  <div
                    className="ved-pin-overlay"
                    style={{
                      left: `${(inspectedEdit.rect.x / viewportDims.width) * 100}%`,
                      top: `${(inspectedEdit.rect.y / viewportDims.height) * 100}%`,
                      width: `${Math.max(1, (inspectedEdit.rect.w / viewportDims.width) * 100)}%`,
                      height: `${Math.max(1, (inspectedEdit.rect.h / viewportDims.height) * 100)}%`,
                    }}
                  />
                )}
              </div>
            ) : (
              <div className="ved-embed-frame">
                <WebViewer
                  url={effectiveUrl}
                  proxyUrl={proxyUrl}
                  viewportWidth={viewport === "mobile" ? VIEWPORT_DIMS.mobile.width : undefined}
                  viewportHeight={viewport === "mobile" ? VIEWPORT_DIMS.mobile.height : undefined}
                />
              </div>
            )}
          </div>
        </section>

        {/* Workbench Column */}
        <aside className="ved-workbench" aria-label="Visual edit inspector and verification">
          {/* 1. Click-to-Inspect & Pin Chip */}
          <section className="ved-card" data-testid="ved-inspect-card">
            <header className="ved-card-head">
              <span className="ved-eyebrow">
                <Crosshair size={11} />
                <span>Inspect &amp; Grounded Pin</span>
              </span>
              {webAnnotations.length > 0 && (
                <span className="ved-meta-mono">{webAnnotations.length} saved</span>
              )}
            </header>

            {inspectedEdit ? (
              <div className="ved-inspect-body">
                <div className="ved-pin-header">
                  {inspectedEdit.sourceLocation ? (
                    <span className="ved-src-badge" data-testid="ved-src-badge" title="Grounded source location">
                      {inspectedEdit.sourceLocation}
                    </span>
                  ) : (
                    <span className="ved-src-badge is-ungrounded">ungrounded</span>
                  )}
                  <span className="ved-meta-mono">
                    &lt;{inspectedEdit.tagName.toLowerCase()}&gt; · {Math.round(inspectedEdit.rect.w)}×
                    {Math.round(inspectedEdit.rect.h)}
                  </span>
                </div>

                <div className="ved-selector-readout" title={inspectedEdit.selector}>
                  {inspectedEdit.selector}
                </div>

                {inspectedEdit.cropDataUrl && (
                  <img
                    src={inspectedEdit.cropDataUrl}
                    alt={`Crop of ${inspectedEdit.selector}`}
                    className="ved-crop-preview"
                  />
                )}

                {Object.keys(inspectedEdit.computedStyles).length > 0 && (
                  <div className="ved-styles-grid">
                    {Object.entries(inspectedEdit.computedStyles)
                      .slice(0, 8)
                      .map(([prop, val]) => (
                        <div key={prop} className="ved-style-kv">
                          <span className="ved-style-k">{prop}</span>
                          <span className="ved-style-v" title={val}>
                            {val}
                          </span>
                        </div>
                      ))}
                  </div>
                )}
              </div>
            ) : (
              <div className="ved-empty-note">
                Click any element on the Stream canvas or enter a selector above to inspect its grounded source
                location and computed styles.
              </div>
            )}

            <div className="ved-pin-composer">
              <input
                type="text"
                data-testid="ved-pin-comment-input"
                aria-label="Visual annotation comment"
                placeholder="Describe the change or visual issue..."
                value={pinComment}
                onChange={(e) => setPinComment(e.target.value)}
                className="ved-mono-input"
              />
              <div className="ved-pin-actions">
                <AttachmentActions
                  destinations={destinations}
                  disabled={!onImportToChat}
                  onAdd={handleAddToDraft}
                  onFixNow={onCreateAnnotation ? () => void handleFixNow() : undefined}
                  fixNowDisabled={!onCreateAnnotation || fixNowBusy}
                  fixNowBusy={fixNowBusy}
                />
              </div>
            </div>
          </section>

          {/* 2. 0ms Live What-If Controls + Worktree Apply */}
          <section className="ved-card" data-testid="ved-whatif-card">
            <header className="ved-card-head">
              <span className="ved-eyebrow">
                <Sliders size={11} />
                <span>
                  <span style={{ textTransform: "none" }}>0ms</span> Live What-If
                </span>
              </span>
              <button
                type="button"
                className="btn xs ghost"
                onClick={() => pushWhatIfOverrides(EMPTY_WHATIF)}
                title="Reset What-If overrides"
              >
                <RotateCcw size={11} />
                <span>Reset</span>
              </button>
            </header>

            <div className="ved-whatif-grid">
              <label className="ved-whatif-row">
                <span className="ved-whatif-label">padding</span>
                <input
                  type="range"
                  min={0}
                  max={64}
                  step={2}
                  value={parsePixelValue(whatIf.padding || inspectedEdit?.computedStyles.padding, 0)}
                  onChange={(e) =>
                    pushWhatIfOverrides({ ...whatIf, padding: `${e.target.value}px` }, "padding")
                  }
                />
                <input
                  type="text"
                  data-testid="ved-whatif-padding"
                  placeholder={inspectedEdit?.computedStyles.padding || "12px"}
                  value={whatIf.padding}
                  onChange={(e) =>
                    pushWhatIfOverrides({ ...whatIf, padding: e.target.value }, "padding")
                  }
                  className="ved-whatif-val"
                />
              </label>

              <label className="ved-whatif-row">
                <span className="ved-whatif-label">gap</span>
                <input
                  type="range"
                  min={0}
                  max={48}
                  step={2}
                  value={parsePixelValue(whatIf.gap || inspectedEdit?.computedStyles.gap, 0)}
                  onChange={(e) =>
                    pushWhatIfOverrides({ ...whatIf, gap: `${e.target.value}px` }, "gap")
                  }
                />
                <input
                  type="text"
                  data-testid="ved-whatif-gap"
                  placeholder={inspectedEdit?.computedStyles.gap || "8px"}
                  value={whatIf.gap}
                  onChange={(e) => pushWhatIfOverrides({ ...whatIf, gap: e.target.value }, "gap")}
                  className="ved-whatif-val"
                />
              </label>

              <label className="ved-whatif-row">
                <span className="ved-whatif-label">fontSize</span>
                <input
                  type="range"
                  min={10}
                  max={48}
                  step={1}
                  value={parsePixelValue(whatIf.fontSize || inspectedEdit?.computedStyles.fontSize, 14)}
                  onChange={(e) =>
                    pushWhatIfOverrides({ ...whatIf, fontSize: `${e.target.value}px` }, "fontSize")
                  }
                />
                <input
                  type="text"
                  data-testid="ved-whatif-fontSize"
                  placeholder={inspectedEdit?.computedStyles.fontSize || "16px"}
                  value={whatIf.fontSize}
                  onChange={(e) =>
                    pushWhatIfOverrides({ ...whatIf, fontSize: e.target.value }, "fontSize")
                  }
                  className="ved-whatif-val"
                />
              </label>

              <label className="ved-whatif-row">
                <span className="ved-whatif-label">borderRadius</span>
                <input
                  type="range"
                  min={0}
                  max={32}
                  step={1}
                  value={parsePixelValue(
                    whatIf.borderRadius || inspectedEdit?.computedStyles.borderRadius,
                    0,
                  )}
                  onChange={(e) =>
                    pushWhatIfOverrides(
                      { ...whatIf, borderRadius: `${e.target.value}px` },
                      "borderRadius",
                    )
                  }
                />
                <input
                  type="text"
                  data-testid="ved-whatif-borderRadius"
                  placeholder={inspectedEdit?.computedStyles.borderRadius || "0px"}
                  value={whatIf.borderRadius}
                  onChange={(e) =>
                    pushWhatIfOverrides({ ...whatIf, borderRadius: e.target.value }, "borderRadius")
                  }
                  className="ved-whatif-val"
                />
              </label>

              <label className="ved-whatif-row">
                <span className="ved-whatif-label">opacity</span>
                <input
                  type="range"
                  min={0}
                  max={1}
                  step={0.05}
                  value={parseOpacityValue(whatIf.opacity || inspectedEdit?.computedStyles.opacity)}
                  onChange={(e) =>
                    pushWhatIfOverrides({ ...whatIf, opacity: e.target.value }, "opacity")
                  }
                />
                <input
                  type="text"
                  data-testid="ved-whatif-opacity"
                  placeholder={inspectedEdit?.computedStyles.opacity || "1"}
                  value={whatIf.opacity}
                  onChange={(e) =>
                    pushWhatIfOverrides({ ...whatIf, opacity: e.target.value }, "opacity")
                  }
                  className="ved-whatif-val"
                />
              </label>

              <label className="ved-whatif-row">
                <span className="ved-whatif-label">color</span>
                <input
                  type="color"
                  value={toHexColorOrFallback(
                    whatIf.color || inspectedEdit?.computedStyles.color,
                    readCssToken("--ved-default-color"),
                  )}
                  onChange={(e) =>
                    pushWhatIfOverrides({ ...whatIf, color: e.target.value }, "color")
                  }
                  className="ved-color-swatch"
                />
                <input
                  type="text"
                  data-testid="ved-whatif-color"
                  placeholder={inspectedEdit?.computedStyles.color || readCssToken("--ved-default-color")}
                  value={whatIf.color}
                  onChange={(e) =>
                    pushWhatIfOverrides({ ...whatIf, color: e.target.value }, "color")
                  }
                  className="ved-whatif-val"
                />
              </label>

              <label className="ved-whatif-row">
                <span className="ved-whatif-label">background</span>
                <input
                  type="color"
                  value={toHexColorOrFallback(
                    whatIf.background || inspectedEdit?.computedStyles.backgroundColor,
                    readCssToken("--ved-default-bg"),
                  )}
                  onChange={(e) =>
                    pushWhatIfOverrides({ ...whatIf, background: e.target.value }, "background")
                  }
                  className="ved-color-swatch"
                />
                <input
                  type="text"
                  data-testid="ved-whatif-background"
                  placeholder={inspectedEdit?.computedStyles.backgroundColor || readCssToken("--ved-default-bg")}
                  value={whatIf.background}
                  onChange={(e) =>
                    pushWhatIfOverrides({ ...whatIf, background: e.target.value }, "background")
                  }
                  className="ved-whatif-val"
                />
              </label>
            </div>

            <div className="ved-worktree-bar">
              <button
                type="button"
                data-testid="ved-apply-worktree-btn"
                className="btn xs primary"
                disabled={!projectId || applyBusy || (Object.keys(activeOverridesMap).length === 0 && !pinComment.trim())}
                onClick={() => void handleApplyToWorktree()}
              >
                <span>{applyBusy ? "Applying..." : "Apply to Worktree"}</span>
              </button>

              {verificationGates.length > 0 && (
                <div className="nous-ship-pair" data-testid="ved-ship-pair">
                  <button
                    type="button"
                    className="nous-ship-pair-fix"
                    data-testid="ved-request-fix-btn"
                    disabled={!onCreateAnnotation || fixNowBusy}
                    onClick={() => {
                      const failedNames = verificationGates
                        .filter((g) => !g.passed)
                        .map((g) => `${g.gate}: ${g.detail}`)
                        .join("; ");
                      void handleFixNow(
                        failedNames
                          ? `Fix failed preview gates (${failedNames})`
                          : `Refine ${inspectedEdit?.selector ?? effectiveUrl}`,
                      );
                    }}
                  >
                    <Wrench size={11} />
                    <span>REQUEST FIX</span>
                  </button>
                  <button
                    type="button"
                    className="nous-ship-pair-merge"
                    data-testid="ved-approve-merge-btn"
                    disabled={!projectId || failedGatesCount > 0 || !onApproveAndMerge}
                    onClick={() => {
                      if (projectId) onApproveAndMerge?.(projectId);
                    }}
                  >
                    <GitMerge size={11} />
                    <span>APPROVE &amp; MERGE</span>
                  </button>
                </div>
              )}
            </div>

            {verificationGates.length > 0 && (
              <div className="ved-gates-list" data-testid="ved-gates-list">
                {verificationGates.map((gate) => (
                  <div key={gate.gate} className={`ved-gate-row ${gate.passed ? "pass" : "fail"}`}>
                    {gate.passed ? (
                      <CheckCircle2 size={12} className="ved-pass-icon" />
                    ) : (
                      <XCircle size={12} className="ved-fail-icon" />
                    )}
                    <span className="ved-gate-name">{gate.gate}</span>
                    <span className="ved-gate-detail" title={gate.detail}>
                      {gate.detail}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </section>

          {/* 3. Timestamped Visual Assertion Checklist */}
          <section className="ved-card" data-testid="ved-qa-panel">
            <header className="ved-card-head">
              <span className="ved-eyebrow">
                <Eye size={11} />
                <span>Visual Assertion Checklist</span>
              </span>
              {qaReport && (
                <span className={`ved-qa-badge ${qaReport.passed ? "pass" : "fail"}`}>
                  {qaReport.passed ? "PASS" : "FAIL"} · {qaReport.assertions.length}
                </span>
              )}
            </header>

            {qaReport ? (
              <>
                <div className="ved-assertions-list" role="listbox" aria-label="Visual QA assertions">
                  {qaReport.assertions.map((assertion) => {
                    const isSelected = selectedAssertion?.id === assertion.id;
                    return (
                      <button
                        key={assertion.id}
                        type="button"
                        role="option"
                        aria-selected={isSelected}
                        data-testid={`ved-assertion-${assertion.id}`}
                        className={`ved-assertion-row ${isSelected ? "selected" : ""}`}
                        onClick={() => setSelectedAssertionId(assertion.id)}
                      >
                        <span className={assertion.passed ? "ved-pass-icon" : "ved-fail-icon"}>
                          {assertion.passed ? <CheckCircle2 size={12} /> : <XCircle size={12} />}
                        </span>
                        <span className="ved-assertion-ts">
                          {formatMsTimestamp(assertion.timestampMs, qaReport.createdAt)}
                        </span>
                        <span className="ved-assertion-vp">{assertion.viewport.toUpperCase()}</span>
                        <span className="ved-assertion-copy">
                          <span className="ved-assertion-label">{assertion.label}</span>
                          <span className="ved-assertion-detail">{assertion.detail}</span>
                        </span>
                      </button>
                    );
                  })}
                </div>

                {screenshotSrc && (
                  <div className="ved-qa-shot">
                    <div className="ved-meta-mono">
                      Screenshot · {activeAssertionScreenshot?.viewport.toUpperCase()} ·{" "}
                      {activeAssertionScreenshot?.path}
                    </div>
                    <img
                      src={screenshotSrc}
                      alt={`Visual QA ${activeAssertionScreenshot?.viewport ?? "preview"} capture`}
                      className="ved-qa-shot-img"
                    />
                  </div>
                )}

                <div className="ved-qa-diag" data-testid="ved-qa-diagnostics">
                  <div className="ved-diag-pill">
                    <span>Console Errors</span>
                    <strong className={qaReport.consoleErrors.length > 0 ? "fail" : "pass"}>
                      {qaReport.consoleErrors.length}
                    </strong>
                  </div>
                  <div className="ved-diag-pill">
                    <span>Failed Requests</span>
                    <strong className={qaReport.failedRequests.length > 0 ? "fail" : "pass"}>
                      {qaReport.failedRequests.length}
                    </strong>
                  </div>
                  <div className="ved-diag-pill">
                    <span>Overflow</span>
                    <strong className={qaReport.overflowIssues.length > 0 ? "fail" : "pass"}>
                      {qaReport.overflowIssues.length}
                    </strong>
                  </div>
                  <div className="ved-diag-pill">
                    <span>Broken Images</span>
                    <strong className={qaReport.brokenImages.length > 0 ? "fail" : "pass"}>
                      {qaReport.brokenImages.length}
                    </strong>
                  </div>
                </div>

                {(qaReport.consoleErrors.length > 0 ||
                  qaReport.failedRequests.length > 0 ||
                  qaReport.overflowIssues.length > 0 ||
                  qaReport.brokenImages.length > 0) && (
                  <ul className="ved-diag-list">
                    {qaReport.consoleErrors.map((err, i) => (
                      <li key={`ce-${i}-${err.slice(0, 24)}`}>
                        <AlertTriangle size={11} /> <span>console: {err}</span>
                      </li>
                    ))}
                    {qaReport.failedRequests.map((req, i) => (
                      <li key={`fr-${i}-${req.slice(0, 24)}`}>
                        <AlertTriangle size={11} /> <span>network: {req}</span>
                      </li>
                    ))}
                    {qaReport.overflowIssues.map((ov, i) => (
                      <li key={`ov-${i}-${ov.slice(0, 24)}`}>
                        <AlertTriangle size={11} /> <span>overflow: {ov}</span>
                      </li>
                    ))}
                    {qaReport.brokenImages.map((img, i) => (
                      <li key={`bi-${i}-${img.slice(0, 24)}`}>
                        <AlertTriangle size={11} /> <span>broken img: {img}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </>
            ) : (
              <div className="ved-empty-note">
                Run Visual QA to capture Desktop (1280×800) &amp; Mobile (390×844) assertions, console errors,
                failed requests, horizontal overflow, and broken image checks.
              </div>
            )}
          </section>

          {/* 4. Optional Preview Server Logs */}
          {logsOpen && (
            <section className="ved-card" data-testid="ved-logs-panel">
              <header className="ved-card-head">
                <span className="ved-eyebrow">
                  <Terminal size={11} />
                  <span>Preview Server Logs</span>
                </span>
                <button type="button" className="btn xs ghost" onClick={() => void fetchLogs()}>
                  <RefreshCw size={11} />
                </button>
              </header>
              <pre className="ved-logs-pre">
                {logsLines.length > 0 ? logsLines.join("\n") : "No preview server log output yet."}
              </pre>
            </section>
          )}
        </aside>
      </div>
    </div>
  );
}
