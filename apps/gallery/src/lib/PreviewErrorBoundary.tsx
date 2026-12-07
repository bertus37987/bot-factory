import { Component, type ReactNode } from "react";
import { errorMessage } from "./errors";

interface PreviewErrorBoundaryProps {
  /** Rendered instead of the preview when it throws. Receives the printable message. */
  fallback: (message: string) => ReactNode;
  /** Called once per caught error, so the frame can report it to the shell. */
  onError?: (message: string) => void;
  children: ReactNode;
}

interface PreviewErrorBoundaryState {
  message: string | null;
}

/**
 * Catches render-phase errors from a preview.
 *
 * A boundary cannot catch everything: event handlers, promises, and module-level throw or
 * import failure never reach it. The frame entry handles the import case separately, and
 * a preview that throws from an event handler will surface in the frame console rather
 * than here. That limitation is real and not papered over.
 */
export class PreviewErrorBoundary extends Component<PreviewErrorBoundaryProps, PreviewErrorBoundaryState> {
  state: PreviewErrorBoundaryState = { message: null };

  static getDerivedStateFromError(error: unknown): PreviewErrorBoundaryState {
    return { message: errorMessage(error) };
  }

  componentDidCatch(error: unknown): void {
    this.props.onError?.(errorMessage(error));
  }

  render(): ReactNode {
    if (this.state.message !== null) return this.props.fallback(this.state.message);
    return this.props.children;
  }
}
