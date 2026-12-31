export interface ChecksRecord {
  state: string | null;
  checks: Array<{ name: string; status: string; conclusion: string | null; kind?: "status" }>;
  total?: number;
}

export type RunKindRecord = "feature" | "followup" | "restack";

export type TargetKindRecord =
  | "file"
  | "linear"
  | "jira"
  | "notion"
  | "github"
  | "prompt"
  | "none"
  | "pr"
  | "branch";

export type RunnerRecord = "t3" | "rex";

// Databases written by older versions can also hold "open", which counts as no gate.
export type GateRecord = "closed";

export interface TriggerRecord {
  reviewId: string | null;
  threads: string[];
  checks: string[];
  headSha: string;
  threadComments?: Record<string, string>;
  handledComments?: Record<string, string>;
  changesRequestedReviewId?: string | null;
}

export interface NextRunRecord {
  kind: Exclude<RunKindRecord, "feature">;
  trigger: TriggerRecord | null;
  gate: GateRecord | null;
  startSha: string | null;
  resume: boolean;
  restack?: RestackRecord;
}

export interface RestackRecord {
  base: string;
  cut: string;
  // Set only when reconciling a conflict, never when a parent moved.
  baseSha?: string;
  // The base commit this restack should land on. Unknown when the parent merged.
  targetSha?: string;
}

export interface RunResultRecord {
  status: "done" | "needs_input" | "failed" | "cancelled";
  reason?: string;
  // Set when the agent stopped to ask something partway through a turn.
  midTurn?: boolean;
}

// A decision the agent asked a human for with openmill needs-input.
export interface InputRequestRecord {
  reason: string;
  requestedAt: number;
  // Whether the turn that asked has ended, so the next one can only be the user's reply.
  settled: boolean;
}

export interface Job {
  key: number;
  id: string;
  repoPath: string;
  targetKind: TargetKindRecord;
  targetRef: string | null;
  interactive: boolean;
  baseBranch: string | null;
  prBaseBranch: string | null;
  requestedBase: string | null;
  branchName: string;
  worktreePath: string;
  runner: RunnerRecord;
  agent: string | null;
  model: string | null;
  effort: string | null;
  state: string;
  blockedReason: string | null;
  // Only set while the job is in needs_input.
  inputRequest: InputRequestRecord | null;
  prUrl: string | null;
  prTitle: string | null;
  threadId: string | null;
  threadLink: string | null;
  agentSessionId: string | null;
  rexSessionId: string | null;
  nextRun: NextRunRecord | null;
  restack: RestackRecord | null;
  createdAt: Date;
  updatedAt: Date;
}

export type NewJob = Partial<Job> &
  Pick<Job, "id" | "repoPath" | "targetKind" | "branchName" | "worktreePath">;

export interface Run {
  id: number;
  jobKey: number;
  agent: string | null;
  model: string | null;
  effort: string | null;
  kind: RunKindRecord;
  trigger: TriggerRecord | null;
  gate: GateRecord | null;
  startSha: string | null;
  restack: RestackRecord | null;
  threadId: string | null;
  runnerRunId: string | null;
  statusAt: Date | null;
  deliveredAt: Date | null;
  startedAt: Date;
  endedAt: Date | null;
  result: RunResultRecord | null;
}

export type NewRun = Partial<Run> & Pick<Run, "jobKey">;

export interface PrObservationRow {
  jobKey: number;
  prUrl: string;
  polledAt: Date;
  state: string;
  headSha: string;
  checks: ChecksRecord;
  unresolvedThreads: string[];
  heldThreads: string[];
  latestReviewId: string | null;
  threadComments: Record<string, string>;
  changesRequestedReviewId: string | null;
  readyNotifiedSha: string | null;
  mergeable: boolean | null;
}

export type NewPrObservationRow = Partial<PrObservationRow> &
  Pick<
    PrObservationRow,
    "jobKey" | "prUrl" | "polledAt" | "state" | "headSha" | "checks" | "unresolvedThreads"
  >;
