import { ExternalLink, FileText } from "lucide-react";
import type { JSX } from "react";

export interface PdfViewerProps {
  projectId: string;
  filePath: string;
}

export function PdfViewer({ projectId, filePath }: PdfViewerProps): JSX.Element {
  const src = `/api/projects/${encodeURIComponent(projectId)}/artifact?path=${encodeURIComponent(filePath)}`;

  return (
    <div
      className="iab-pdf-viewer"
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
          <FileText size={13} strokeWidth={1.6} />
          <span className="mono-tag">{filePath}</span>
        </span>
        <a
          href={src}
          target="_blank"
          rel="noopener noreferrer"
          className="btn xs ghost"
          style={{ textDecoration: "none" }}
        >
          <span>Open PDF</span>
          <ExternalLink size={12} strokeWidth={1.6} />
        </a>
      </div>
      <iframe
        title={`PDF preview: ${filePath}`}
        src={src}
        style={{
          flex: 1,
          width: "100%",
          border: "none",
          background: "var(--bg-canvas)",
        }}
      />
    </div>
  );
}
