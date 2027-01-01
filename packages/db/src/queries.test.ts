import { afterEach, beforeEach, expect, test } from "vitest";
import { openDb, type Db } from "./client.ts";
import {
  deleteJobs,
  deleteObservation,
  getJob,
  getObservation,
  getRun,
  insertJob,
  insertRun,
  latestRuns,
  listDependencies,
  listObservations,
  listRunsForJobs,
  saveObservation,
  setDependencies,
  setPendingAction,
  updateJob,
  updateObservation,
  updateRun,
} from "./queries.ts";

let db: Db;

beforeEach(() => {
  db = openDb(":memory:");
});

afterEach(() => {
  db.close();
});

function addJob(id: string, overrides: Partial<Parameters<typeof insertJob>[1]> = {}) {
  return insertJob(db, {
    id,
    repoId: "/repo",
    repoPath: "/repo",
    targetKind: "file",
    targetRef: `${id}.md`,
    branchName: `openmill/${id}`,
    worktreePath: `/worktrees/${id}`,
    runner: "rex",
    ...overrides,
  });
}

test("round-trips jobs with defaults and JSON columns", () => {
  const job = addJob("a");

  expect(job.state).toBe("queued");
  expect(job.targetKind).toBe("file");
  expect(job.targetRef).toBe("a.md");
  expect(job.interactive).toBe(false);
  expect(job.nextRun).toBeNull();
  expect(job.createdAt).toBeInstanceOf(Date);

  const interactiveJob = addJob("b", {
    targetKind: "none",
    targetRef: null,
    interactive: true,
  });

  expect(getJob(db, interactiveJob.key)).toMatchObject({
    id: "b",
    targetKind: "none",
    targetRef: null,
    interactive: true,
  });

  const linearJob = addJob("eng-142", {
    targetKind: "linear",
    targetRef: "https://linear.app/acme/issue/ENG-142",
  });

  expect(getJob(db, linearJob.key)).toMatchObject({
    id: "eng-142",
    targetKind: "linear",
    targetRef: "https://linear.app/acme/issue/ENG-142",
    interactive: false,
  });

  const githubJob = addJob("gh-123", {
    targetKind: "github",
    targetRef: "https://github.com/owner/repo/issues/123",
  });

  expect(getJob(db, githubJob.key)).toMatchObject({
    id: "gh-123",
    targetKind: "github",
    targetRef: "https://github.com/owner/repo/issues/123",
    interactive: false,
  });

  const nextRun = {
    kind: "followup" as const,
    trigger: { reviewId: null, threads: ["t1"], checks: [], headSha: "abc" },
    gate: "closed" as const,
    startSha: null,
    resume: true,
  };

  updateJob(db, job.key, { state: "running", nextRun, prUrl: null });

  const updated = getJob(db, job.key);

  expect(updated?.state).toBe("running");
  expect(updated?.nextRun).toEqual(nextRun);
  expect(updated?.updatedAt.getTime()).toBeGreaterThanOrEqual(job.updatedAt.getTime());
});

test("round-trips runs with thread ids, dates, and JSON", () => {
  const job = addJob("a");
  const run = insertRun(db, { jobKey: job.key, agent: "codex", effort: "high" });

  expect(run.kind).toBe("feature");
  expect(run.threadId).toBeNull();
  expect(run.endedAt).toBeNull();

  const endedAt = new Date(1_765_000_000_123);

  updateRun(db, run.id, {
    threadId: "thread-1",
    runnerRunId: "run-1",
    endedAt,
    result: { status: "failed", reason: "x" },
  });

  expect(getRun(db, run.id)).toMatchObject({
    agent: "codex",
    threadId: "thread-1",
    runnerRunId: "run-1",
    endedAt,
    result: { status: "failed", reason: "x" },
  });

  const later = insertRun(db, { jobKey: job.key });

  expect(later.effort).toBeNull();
  expect(latestRuns(db, [job.key]).get(job.key)?.id).toBe(later.id);
});

test("replaces dependencies and cascades deletes", () => {
  const a = addJob("a");
  const b = addJob("b");
  const c = addJob("c");

  setDependencies(db, a.key, [b.key, c.key]);
  setDependencies(db, a.key, [c.key]);
  expect(listDependencies(db)).toEqual([[a.key, c.key]]);

  db.$client.prepare(`DELETE FROM jobs WHERE "key" = ?`).run(c.key);
  expect(listDependencies(db)).toEqual([]);
});

test("deletes jobs with their runs, dependencies, and observations", () => {
  const a = addJob("a");
  const b = addJob("b");
  const run = insertRun(db, { jobKey: a.key, agent: "codex", effort: "high" });

  setDependencies(db, b.key, [a.key]);
  saveObservation(db, {
    jobKey: a.key,
    prUrl: "https://example.com/pr/1",
    polledAt: new Date(1_765_000_000_000),
    state: "MERGED",
    headSha: "abc",
    checks: { state: null, checks: [] },
    unresolvedThreads: [],
  });

  deleteJobs(db, [a.key]);

  expect(getJob(db, a.key)).toBeUndefined();
  expect(getJob(db, b.key)).toBeDefined();
  expect(getRun(db, run.id)).toBeUndefined();
  expect(getObservation(db, a.key)).toBeUndefined();
  expect(listDependencies(db)).toEqual([]);
});

test("upserts PR observations", () => {
  const job = addJob("a");
  const observation = {
    jobKey: job.key,
    prUrl: "https://example.com/pr/1",
    polledAt: new Date(1_765_000_000_000),
    state: "OPEN",
    headSha: "abc",
    checks: { state: null, checks: [] },
    unresolvedThreads: ["t1"],
    threadComments: { t1: "c1" },
    changesRequestedReviewId: "r1",
  };

  saveObservation(db, observation);
  saveObservation(db, { ...observation, headSha: "def", mergeable: true });
  updateObservation(db, job.key, { readyNotifiedSha: "def" });

  expect(getObservation(db, job.key)).toEqual({
    ...observation,
    headSha: "def",
    mergeable: true,
    heldThreads: [],
    latestReviewId: null,
    readyNotifiedSha: "def",
  });
});

test("batches runs and observations by job keys and sets pendingAction without bumping updatedAt", () => {
  const a = addJob("a", { state: "cancelled" });
  const b = addJob("b");
  const runA = insertRun(db, { jobKey: a.key, agent: "codex" });
  const runB = insertRun(db, { jobKey: b.key, agent: "claude" });

  saveObservation(db, {
    jobKey: b.key,
    prUrl: "https://example.com/pr/2",
    polledAt: new Date(1_765_000_000_000),
    state: "OPEN",
    headSha: "sha-b",
    checks: { state: null, checks: [] },
    unresolvedThreads: [],
  });

  expect(listRunsForJobs(db, [])).toEqual([]);
  expect(listRunsForJobs(db, [a.key, b.key]).map((run) => run.id)).toEqual([runA.id, runB.id]);
  expect(listObservations(db, [])).toEqual([]);
  expect(listObservations(db, [a.key, b.key]).map((obs) => obs.jobKey)).toEqual([b.key]);

  setPendingAction(db, a.key, "prune");
  expect(getJob(db, a.key)).toMatchObject({
    pendingAction: "prune",
    updatedAt: a.updatedAt,
  });

  deleteObservation(db, b.key);
  expect(getObservation(db, b.key)).toBeUndefined();
});
