import { useCallback, useEffect, useRef, useState, type JSX } from "react";
import { displayTitle, type PreviewEntry, type PreviewKind } from "../lib/manifest";
import { frameUrl, postConfigToFrame, type ThemeName } from "../lib/protocol";
import { useFrameMessages } from "../lib/useFrameMessages";

export interface PreviewFrameProps {
  entry: PreviewEntry;
  theme: ThemeName;
  zoom: number;
  /** Grid thumbnails are inert: the cell's overlay button owns clicks and the tab order. */
  thumbnail?: boolean;
  className?: string;
  onFrameReady?: (id: string, info: { kind: PreviewKind; title: string }) => void;
  onFrameError?: (id: string, message: string) => void;
}

/**
 * One preview iframe plus the theme/zoom channel.
 *
 * The frame reads its first theme from its own URL, so the theme must never reach `src`:
 * putting it there would reload the document and throw away the preview's state on every
 * theme toggle. Changes go through postMessage instead, and the caller re-keys this
 * component only when it genuinely wants a fresh document.
 */
export function PreviewFrame(props: PreviewFrameProps): JSX.Element {
  const { entry, theme, zoom, thumbnail = false, className, onFrameReady, onFrameError } = props;
  const frameRef = useRef<HTMLIFrameElement | null>(null);
  const [loaded, setLoaded] = useState(false);

  useFrameMessages({ onReady: onFrameReady, onError: onFrameError });

  const initialTheme = useRef(theme).current;
  const src = frameUrl(entry.id, initialTheme, window.location.href);

  const config = useRef({ theme, zoom });
  const pushConfig = useCallback(() => {
    postConfigToFrame(frameRef.current?.contentWindow ?? null, config.current.theme, config.current.zoom);
  }, []);

  useEffect(() => {
    config.current = { theme, zoom };
    pushConfig();
  }, [theme, zoom, pushConfig]);

  return (
    <iframe
      ref={frameRef}
      className={className ? `gallery-frame ${className}` : "gallery-frame"}
      data-loaded={loaded ? "true" : "false"}
      data-thumbnail={thumbnail ? "true" : undefined}
      inert={thumbnail ? true : undefined}
      tabIndex={thumbnail ? -1 : undefined}
      title={`Preview of ${displayTitle(entry)}`}
      src={src}
      onLoad={() => {
        setLoaded(true);
        // The document only listens once its module has run, so the first push lands here.
        pushConfig();
      }}
    />
  );
}
