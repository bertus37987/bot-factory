/** Turns anything thrown into a printable message. Never throws itself. */
export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message || error.name;
  if (typeof error === "string") return error;
  if (typeof error === "object" && error !== null) {
    const record = error as Record<string, unknown>;
    if (typeof record.message === "string") return record.message;
  }
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}
