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
    repoPath: "text",
    docPath: "text",
    docSnapshot: "text",
    projectSnapshot: "text",
    baseBranch: "text",
    prBaseBranch: "text",
    requestedBase: "text",
    branchName: "text",
    worktreePath: "text",
    agent: "text",
    permissionMode: "text",
    terminal: "text",
    model: "text",
    effort: "text",
    state: "text",
    blockedReason: "text",
    prUrl: "text",
    sessionId: "text",
    nextRun: "json",
    restack: "json",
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
    sessionId: "text",
    blockId: "text",
    transcriptPath: "text",
    busy: "boolean",
    waitingSince: "timestamp",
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
    latestReviewId: "text",
    readyNotifiedSha: "text",
    mergeable: "boolean",
  },
};
