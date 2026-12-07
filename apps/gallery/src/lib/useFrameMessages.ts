import { useEffect, useRef } from "react";
import { FRAME_ERROR, FRAME_READY, parseFrameMessage } from "./protocol";

interface FrameMessageHandlers {
  onReady?: (id: string, info: { kind: "element" | "page"; title: string }) => void;
  onError?: (id: string, message: string) => void;
}

/**
 * Shell-side listener for frame messages.
 *
 * The origin check is not optional: previews are arbitrary code and anything on the page
 * can post to the window. Only same-origin, structurally valid messages reach a handler.
 * Handlers live in a ref so subscribing once does not depend on caller memoisation.
 */
export function useFrameMessages(handlers: FrameMessageHandlers): void {
  const handlersRef = useRef(handlers);
  handlersRef.current = handlers;

  useEffect(() => {
    const listener = (event: MessageEvent): void => {
      if (event.origin !== window.location.origin) return;
      const message = parseFrameMessage(event.data);
      if (!message) return;
      if (message.type === FRAME_READY) {
        handlersRef.current.onReady?.(message.id, { kind: message.kind, title: message.title });
        return;
      }
      if (message.type === FRAME_ERROR) {
        handlersRef.current.onError?.(message.id, message.message);
      }
    };
    window.addEventListener("message", listener);
    return () => window.removeEventListener("message", listener);
  }, []);
}
