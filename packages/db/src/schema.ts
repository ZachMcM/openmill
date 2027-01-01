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

// Jobs written by older versions can hold "t3", which no longer has a runner.
export type RunnerRecord = "t3" | "rex";

export type PendingActionRecord = "cancel" | "prune";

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
}

export interface TakeoverRecord {
  // Where the agent that did the work left its conversation, or null if openmill couldn't find it.
  transcript: string | null;
  // Why the job stopped, such as a usage limit or the question the agent asked.
  reason: string | null;
}

export interface Job {
  key: number;
  id: string;
  repoId: string;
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
  // The question the agent asked with needs-input, from when it asks until it's answered.
  // While a needs_input job waits for that answer, blockedReason holds it too.
  pendingInputReason: string | null;
  // Why a needs_input job is waiting when it has no open run to hold the reason, as in a turn the
  // user started on a done job. Only for display, unlike blockedReason.
  waitReason: string | null;
  prUrl: string | null;
  prTitle: string | null;
  threadId: string | null;
  sessionLabel: string | null;
  // Only jobs that ran in T3 Code have one.
  threadLink: string | null;
  agentSessionId: string | null;
  rexSessionId: string | null;
  // Set when the job switches agents, until the new agent starts a turn. An agent can exit as soon
  // as its tab opens, and the next launch must still know the worktree holds another agent's work.
  takeover: TakeoverRecord | null;
  nextRun: NextRunRecord | null;
  restack: RestackRecord | null;
  workerId: string | null;
  workerName: string | null;
  pendingAction: PendingActionRecord | null;
  createdAt: Date;
  updatedAt: Date;
}

// repoId and runner are required because their columns still carry migration defaults.
export type NewJob = Partial<Job> &
  Pick<Job, "id" | "repoId" | "repoPath" | "targetKind" | "branchName" | "worktreePath" | "runner">;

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
  // Only runs in T3 Code have one.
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
