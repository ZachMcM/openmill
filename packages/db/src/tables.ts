import type { Job, PrObservationRow, Run } from "./schema.ts";

export type ColumnKind = "text" | "integer" | "boolean" | "timestamp" | "json";

export interface Table<Row> {
  name: string;
  columns: Record<keyof Row & string, ColumnKind>;
}

export const jobs: Table<Job> = {
  name: "jobs",
  columns: {
    key: "integer",
    id: "text",
    repoId: "text",
    repoPath: "text",
    targetKind: "text",
    targetRef: "text",
    interactive: "boolean",
    baseBranch: "text",
    prBaseBranch: "text",
    requestedBase: "text",
    branchName: "text",
    worktreePath: "text",
    runner: "text",
    agent: "text",
    model: "text",
    effort: "text",
    state: "text",
    blockedReason: "text",
    pendingInputReason: "text",
    waitReason: "text",
    prUrl: "text",
    prTitle: "text",
    threadId: "text",
    sessionLabel: "text",
    threadLink: "text",
    agentSessionId: "text",
    rexSessionId: "text",
    takeover: "boolean",
    nextRun: "json",
    restack: "json",
    workerId: "text",
    workerName: "text",
    pendingAction: "text",
    createdAt: "timestamp",
    updatedAt: "timestamp",
  },
};

export const runs: Table<Run> = {
  name: "runs",
  columns: {
    id: "integer",
    jobKey: "integer",
    agent: "text",
    model: "text",
    effort: "text",
    kind: "text",
    trigger: "json",
    gate: "text",
    startSha: "text",
    restack: "json",
    threadId: "text",
    runnerRunId: "text",
    statusAt: "timestamp",
    deliveredAt: "timestamp",
    startedAt: "timestamp",
    endedAt: "timestamp",
    result: "json",
  },
};

export const prObservations: Table<PrObservationRow> = {
  name: "pr_observations",
  columns: {
    jobKey: "integer",
    prUrl: "text",
    polledAt: "timestamp",
    state: "text",
    headSha: "text",
    checks: "json",
    unresolvedThreads: "json",
    heldThreads: "json",
    latestReviewId: "text",
    threadComments: "json",
    changesRequestedReviewId: "text",
    readyNotifiedSha: "text",
    mergeable: "boolean",
  },
};
