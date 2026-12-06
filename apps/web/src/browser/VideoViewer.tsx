import { Film } from "lucide-react";
import { useRef, useState, type JSX } from "react";

export interface VideoViewerProps {
  projectId: string;
  filePath: string;
}

const SPEED_OPTIONS = [0.75, 1, 1.5, 2] as const;

export function VideoViewer({ projectId, filePath }: VideoViewerProps): JSX.Element {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [rate, setRate] = useState<number>(1);
  const src = `/api/projects/${encodeURIComponent(projectId)}/artifact?path=${encodeURIComponent(filePath)}`;

  const handleSpeed = (nextRate: number) => {
    setRate(nextRate);
    if (videoRef.current) {
      videoRef.current.playbackRate = nextRate;
    }
  };

  return (
    <div
      className="iab-video-viewer"
      style={{
        height: "100%",
        display: "flex",
        flexDirection: "column",
        background: "var(--bg-canvas)",
      }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          padding: "8px 12px",
          borderBottom: "var(--hairline)",
          background: "var(--bg-surface)",
          fontSize: "var(--text-xs)",
          color: "var(--ink-secondary)",
        }}
      >
        <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
          <Film size={13} strokeWidth={1.6} />
          <span className="mono-tag">{filePath}</span>
        </span>
        <div style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
          {SPEED_OPTIONS.map((opt) => (
            <button
              key={opt}
              type="button"
              className={`btn xs ${rate === opt ? "primary" : "ghost"}`}
              onClick={() => handleSpeed(opt)}
            >
              {opt}x
            </button>
          ))}
        </div>
      </div>
      <div
        style={{
          flex: 1,
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          padding: 16,
          overflow: "auto",
        }}
      >
        <video
          ref={videoRef}
          src={src}
          controls
          preload="metadata"
          style={{
            maxWidth: "100%",
            maxHeight: "100%",
            borderRadius: "var(--radius-md)",
            border: "var(--hairline)",
            background: "var(--bg-canvas)",
          }}
        >
          <track kind="captions" />
        </video>
      </div>
    </div>
  );
}
