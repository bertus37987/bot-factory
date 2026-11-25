import type { AgentRecord, ProjectRecord, TaskRecord, TeamGoalRecord, VerificationReportRecord } from "@bot-factory/shared";

export type TodoViewMode = "all" | "by_bot" | "by_status";
export type TodoFilterMode = "all" | "active" | "review" | "done";
export type PendingTaskOp = "dispatch" | "verify" | "merge";

export interface TodoCreateInput {
  title: string;
  specMd: string;
  priority: number;
  dependsOn: string[];
  assignedAgentId?: string;
}

export interface TodoBoardViewProps {
  project: ProjectRecord;
  tasks: TaskRecord[];
  agents: AgentRecord[];
  goals: TeamGoalRecord[];
  verifications: VerificationReportRecord[];
  busyAction?: boolean;
  onCreateTask: (input: TodoCreateInput) => Promise<void>;
  onDispatchTask: (taskId: string, agentId?: string) => Promise<void>;
  onVerifyTask: (taskId: string) => Promise<void>;
  onMergeTask: (taskId: string) => Promise<void>;
  onSelectBot?: (agentId: string) => void;
  onOpenBrowserItem?: (
    projectId: string,
    kind: "doc" | "image" | "model_3d" | "code" | "diff",
    target: string,
    label?: string,
  ) => void;
}
