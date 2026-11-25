import { X } from "lucide-react";
import type { JSX } from "react";

export interface ToastItem {
  id: string;
  tone: "info" | "success" | "error";
  message: string;
}

export interface ToastStackProps {
  toasts: ToastItem[];
  onDismiss: (id: string) => void;
}

export function ToastStack({ toasts, onDismiss }: ToastStackProps): JSX.Element | null {
  if (toasts.length === 0) return null;
  return (
    <div className="toast-stack" aria-live="polite">
      {toasts.map((toast) => (
        <div key={toast.id} className={`toast-item ${toast.tone}`}>
          <span>{toast.message}</span>
          <button
            type="button"
            className="btn xs ghost"
            onClick={() => onDismiss(toast.id)}
            aria-label="Dismiss notification"
          >
            <X size={12} strokeWidth={1.6} />
          </button>
        </div>
      ))}
    </div>
  );
}
