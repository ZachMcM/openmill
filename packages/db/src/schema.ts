export interface ChecksRecord {
  state: string | null;
  checks: Array<{ name: string; status: string; conclusion: string | null; kind?: "status" }>;
}

export type RunKindRecord = "feature" | "followup" | "restack";

export type GateRecord = "closed" | "open";

export interface TriggerRecord {
  reviewId: string | null;
  threads: string[];
  checks: string[];
  headSha: string;
}

export interface NextRunRecord {
  kind: Exclude<RunKindRecord, "feature">;
  trigger: TriggerRecord | null;
  gate: GateRecord | null;
  startSha: string | null;
  resume: boolean;
  message?: string;
  restack?: RestackRecord;
}

export interface RestackRecord {
  base: string;
  cut: string;
  baseSha?: string;
}

export interface RunResultRecord {
  status: "done" | "needs_input" | "failed" | "cancelled";
  reason?: string;
}

export interface Job {
  key: number;
  id: string;
  repoPath: string;
  docPath: string;
  docSnapshot: string;
  projectSnapshot: string | null;
  baseBranch: string | null;
  prBaseBranch: string | null;
  requestedBase: string | null;
  branchName: string;
  worktreePath: string;
  agent: string | null;
  permissionMode: string | null;
  terminal: string | null;
  model: string | null;
  effort: string | null;
  state: string;
  blockedReason: string | null;
  prUrl: string | null;
  sessionId: string | null;
  nextRun: NextRunRecord | null;
  restack: RestackRecord | null;
  createdAt: Date;
  updatedAt: Date;
}

export type NewJob = Partial<Job> &
  Pick<Job, "id" | "repoPath" | "docPath" | "docSnapshot" | "branchName" | "worktreePath">;

export interface Run {
  id: number;
  jobKey: number;
  agent: string;
  model: string | null;
  effort: string;
  kind: RunKindRecord;
  trigger: TriggerRecord | null;
  gate: GateRecord | null;
  startSha: string | null;
  restack: RestackRecord | null;
  sessionId: string | null;
  blockId: string | null;
  transcriptPath: string | null;
  busy: boolean;
  waitingSince: Date | null;
  startedAt: Date;
  endedAt: Date | null;
  result: RunResultRecord | null;
}

export type NewRun = Partial<Run> & Pick<Run, "jobKey" | "agent" | "effort">;

export interface PrObservationRow {
  jobKey: number;
  prUrl: string;
  polledAt: Date;
  state: string;
  headSha: string;
  checks: ChecksRecord;
  unresolvedThreads: string[];
  latestReviewId: string | null;
  readyNotifiedSha: string | null;
  mergeable: boolean | null;
}

export type NewPrObservationRow = Partial<PrObservationRow> &
  Pick<
    PrObservationRow,
    "jobKey" | "prUrl" | "polledAt" | "state" | "headSha" | "checks" | "unresolvedThreads"
  >;
