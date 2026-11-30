import type { AgentRecord, TaskRecord, TaskStatus } from "@bot-factory/shared";
import type { TodoFilterMode } from "./todoBoardTypes";

export const PRIORITY_LABELS: Record<number, string> = {
  1: "P1 Critical",
  2: "P2 High",
  3: "P3 Normal",
  4: "P4 Low",
  5: "P5 Backlog",
};

export const STATUS_META: Record<
  TaskStatus,
  { label: string; tone: "neutral" | "active" | "warning" | "danger" | "success" }
> = {
  backlog: { label: "Backlog", tone: "neutral" },
  ready: { label: "Ready", tone: "neutral" },
  claimed: { label: "In Progress", tone: "active" },
  in_review: { label: "In Review", tone: "warning" },
  awaiting_human: { label: "Awaiting Human", tone: "warning" },
  blocked: { label: "Blocked", tone: "danger" },
  completed: { label: "Completed", tone: "success" },
  verified: { label: "Verified", tone: "success" },
  merged: { label: "Merged", tone: "success" },
};

export const STATUS_GROUPS: ReadonlyArray<{
  id: string;
  label: string;
  statuses: ReadonlyArray<TaskStatus>;
  sampleStatus: TaskStatus;
}> = [
  { id: "in_progress", label: "In Progress", statuses: ["claimed"], sampleStatus: "claimed" },
  {
    id: "review",
    label: "Needs Attention / Review",
    statuses: ["awaiting_human", "in_review", "blocked"],
    sampleStatus: "in_review",
  },
  { id: "ready", label: "Ready / Backlog", statuses: ["ready", "backlog"], sampleStatus: "ready" },
  {
    id: "completed",
    label: "Completed (Peer Done)",
    statuses: ["completed"],
    sampleStatus: "completed",
  },
  {
    id: "verified",
    label: "Verified (Ready to Merge)",
    statuses: ["verified"],
    sampleStatus: "verified",
  },
  { id: "merged", label: "Merged to Main", statuses: ["merged"], sampleStatus: "merged" },
];

export const FILTER_OPTIONS: ReadonlyArray<{ id: TodoFilterMode; label: string }> = [
  { id: "all", label: "All" },
  { id: "active", label: "Active" },
  { id: "review", label: "Review" },
  { id: "done", label: "Done" },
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
