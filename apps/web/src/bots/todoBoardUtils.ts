import type { AgentRecord, TaskRecord, TaskStatus } from "@bot-factory/shared";
import type { TodoFilterMode } from "./todoBoardTypes";

export const PRIORITY_LABELS: Record<number, string> = {
  1: "P1 Kritisch",
  2: "P2 Hoch",
  3: "P3 Normal",
  4: "P4 Niedrig",
  5: "P5 Warteschlange",
};

export const STATUS_META: Record<
  TaskStatus,
  { label: string; tone: "neutral" | "active" | "warning" | "danger" | "success" }
> = {
  backlog: { label: "Warteschlange", tone: "neutral" },
  ready: { label: "Bereit", tone: "neutral" },
  claimed: { label: "In Arbeit", tone: "active" },
  in_review: { label: "In Prüfung", tone: "warning" },
  awaiting_human: { label: "Wartet auf dich", tone: "warning" },
  blocked: { label: "Blockiert", tone: "danger" },
  completed: { label: "Erledigt", tone: "success" },
  verified: { label: "Geprüft", tone: "success" },
  merged: { label: "Übernommen", tone: "success" },
};

export const STATUS_GROUPS: ReadonlyArray<{
  id: string;
  label: string;
  statuses: ReadonlyArray<TaskStatus>;
  sampleStatus: TaskStatus;
}> = [
  { id: "in_progress", label: "In Arbeit", statuses: ["claimed"], sampleStatus: "claimed" },
  {
    id: "review",
    label: "Prüfung / Blockiert",
    statuses: ["awaiting_human", "in_review", "blocked"],
    sampleStatus: "in_review",
  },
  { id: "ready", label: "Bereit / Backlog", statuses: ["ready", "backlog"], sampleStatus: "ready" },
  {
    id: "completed",
    label: "Erledigt (Bot fertig)",
    statuses: ["completed"],
    sampleStatus: "completed",
  },
  {
    id: "verified",
    label: "Geprüft (Merge bereit)",
    statuses: ["verified"],
    sampleStatus: "verified",
  },
  { id: "merged", label: "In Main gemerged", statuses: ["merged"], sampleStatus: "merged" },
];

export const FILTER_OPTIONS: ReadonlyArray<{ id: TodoFilterMode; label: string }> = [
  { id: "all", label: "Alle" },
  { id: "active", label: "Aktiv" },
  { id: "review", label: "Prüfung" },
  { id: "done", label: "Fertig" },
];

export function isDoneStatus(status: TaskStatus): boolean {
  return status === "completed" || status === "verified" || status === "merged";
}

export function matchesFilter(task: TaskRecord, filter: TodoFilterMode): boolean {
  switch (filter) {
    case "active":
      return task.status === "backlog" || task.status === "ready" || task.status === "claimed";
    case "review":
      return (
        task.status === "in_review" ||
        task.status === "completed" ||
        task.status === "blocked" ||
        task.status === "awaiting_human"
      );
    case "done":
      return isDoneStatus(task.status);
    case "all":
      return true;
  }
}

export function sortTasks(list: ReadonlyArray<TaskRecord>): TaskRecord[] {
  return [...list].sort((a, b) => a.priority - b.priority || b.createdAt - a.createdAt);
}

export function isDispatchablePeer(agent: AgentRecord): boolean {
  return (
    (agent.scope === "peer" || agent.scope === "sidekick") &&
    agent.status !== "stopped" &&
    agent.status !== "paused" &&
    agent.status !== "error" &&
    agent.status !== "working"
  );
}

export function formatAgentStatusDe(status: string): string {
  switch (status) {
    case "working":
    case "debating":
    case "active":
      return "aktiv";
    case "waiting":
    case "awaiting_human":
      return "wartet";
    case "idle":
      return "bereit";
    case "paused":
      return "pausiert";
    case "stopped":
      return "gestoppt";
    case "error":
      return "Fehler";
    case "completed":
      return "abgeschlossen";
    case "blocked":
      return "blockiert";
    default:
      return status;
  }
}

export function toneClass(tone: "neutral" | "active" | "warning" | "danger" | "success" | "accent"): string {
  switch (tone) {
    case "active":
      return "is-active";
    case "warning":
      return "is-warning";
    case "danger":
      return "is-danger";
    case "success":
      return "is-success";
    case "accent":
      return "is-accent";
    default:
      return "";
  }
}
