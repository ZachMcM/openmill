import { DEFAULT_CONFIG } from "@openmill/core";
import { getJob, insertJob, insertRun, latestRun, listRuns, openDb, type Db } from "@openmill/db";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { GitHub } from "../github.ts";
import { resolvePaths } from "../paths.ts";
import type { Runner, ThreadState } from "../runner/types.ts";
import { isTracked } from "../thread-watcher.ts";
import type { MillContext } from "./context.ts";
import { applyThread } from "./threads.ts";

let db: Db;

beforeEach(() => {
  db = openDb(":memory:");
});

afterEach(() => {
  db.close();
});

function makeContext(): MillContext {
  const github: GitHub = {
    findOpenDraft: async () => undefined,
    graphql: async () => {
      throw new Error("unexpected graphql");
    },
    graphqlResetAt: async () => {
      throw new Error("unexpected graphqlResetAt");
    },
    editPrBase: async () => {},
    token: async () => {
      throw new Error("unexpected token");
    },
  };
  const runner: Runner = {
    ready: async () => ({ ok: true }),
    start: async () => {
      throw new Error("unexpected start");
    },
    send: async () => {
      throw new Error("unexpected send");
    },
    list: async () => [],
    show: async () => undefined,
    open: async () => {},
  };

  return {
    db,
    paths: resolvePaths(),
    runner,
    github,
    log: () => {},
    debug: () => {},
    notifier: () => {},
    config: DEFAULT_CONFIG,
    preparing: new Set(),
    staleHeads: new Map(),
    schedule: () => {},
    emitChange: () => {},
    refresh: async () => undefined,
    wakeThreads: () => {},
  };
}

function makeThread(overrides: Partial<ThreadState> = {}): ThreadState {
  return {
    threadId: "t-1",
    title: "job-1",
    link: "https://app.t3.codes/threads/p/t-1",
    status: "failed",
    activeRunId: null,
    latestRunId: "run:1",
    pendingRequestCount: 0,
    pendingBackgroundTasks: 0,
    branch: "openmill/job-1",
    worktreePath: "/worktrees/job-1",
    linkedPullRequestUrl: null,
    error: "Claude API rate limit reached",
    ...overrides,
  };
}

function addFailedJob(t3RunId: string | null = "run:1", reason = "Claude API rate limit reached") {
  const job = insertJob(db, {
    id: "job-1",
    repoPath: "/repo",
    targetKind: "prompt",
    targetRef: "fix the bug",
    branchName: "openmill/job-1",
    worktreePath: "/worktrees/job-1",
    state: "failed",
    threadId: "t-1",
    prUrl: null,
  });

  insertRun(db, {
    jobKey: job.key,
    effort: "medium",
    kind: "feature",
    threadId: "t-1",
    t3RunId,
    endedAt: new Date(1_765_000_000_000),
    result: { status: "failed", reason },
  });

  return job;
}

describe("failed thread recovery", () => {
  it("tracks failed jobs only when they have a threadId", () => {
    const withThread = addFailedJob();
    const withoutThread = insertJob(db, {
      id: "job-2",
      repoPath: "/repo",
      targetKind: "prompt",
      targetRef: "fix",
      branchName: "openmill/job-2",
      worktreePath: "/worktrees/job-2",
      state: "failed",
      threadId: null,
    });

    expect(isTracked(withThread)).toBe(true);
    expect(isTracked(withoutThread)).toBe(false);
  });

  it("moves a failed job back to running with a fresh open run when the thread resumes", async () => {
    const job = addFailedJob();
    const ctx = makeContext();

    await applyThread(
      ctx,
      job.key,
      makeThread({ status: "running", latestRunId: "run:2", error: null }),
    );

    const updated = getJob(db, job.key);
    const runs = listRuns(db, job.key);

    expect(updated?.state).toBe("running");
    expect(runs).toHaveLength(2);
    expect(runs[0]?.result).toEqual({
      status: "failed",
      reason: "Claude API rate limit reached",
    });
    expect(runs[1]).toMatchObject({
      kind: "feature",
      t3RunId: "run:2",
      endedAt: null,
      result: null,
    });
  });

  it("finishes a failed feature job when a newer turn completed with a PR between polls", async () => {
    const job = addFailedJob();
    const ctx = makeContext();
    const prUrl = "https://github.com/org/repo/pull/42";

    await applyThread(
      ctx,
      job.key,
      makeThread({
        status: "completed",
        latestRunId: "run:2",
        error: null,
        linkedPullRequestUrl: prUrl,
      }),
    );

    const updated = getJob(db, job.key);
    const run = latestRun(db, job.key);

    expect(updated?.state).toBe("done");
    expect(updated?.prUrl).toBe(prUrl);
    expect(run?.t3RunId).toBe("run:2");
    expect(run?.result).toEqual({ status: "done" });
  });

  it("stays failed on an unchanged idle thread and records a new failure without looping", async () => {
    const job = addFailedJob();
    const ctx = makeContext();

    await applyThread(ctx, job.key, makeThread());
    expect(getJob(db, job.key)?.state).toBe("failed");
    expect(listRuns(db, job.key)).toHaveLength(1);

    await applyThread(
      ctx,
      job.key,
      makeThread({ latestRunId: "run:2", error: "still rate limited" }),
    );
    expect(getJob(db, job.key)?.state).toBe("failed");
    expect(listRuns(db, job.key)).toHaveLength(2);
    expect(latestRun(db, job.key)?.result).toEqual({
      status: "failed",
      reason: "still rate limited",
    });

    await applyThread(
      ctx,
      job.key,
      makeThread({ latestRunId: "run:2", error: "still rate limited" }),
    );
    expect(listRuns(db, job.key)).toHaveLength(2);
  });

  it("does not treat a prior idle turn as newer when the failed run has no t3RunId", async () => {
    const job = addFailedJob(null, "t3 thread send failed");
    const ctx = makeContext();

    await applyThread(
      ctx,
      job.key,
      makeThread({ status: "completed", latestRunId: "run:1", error: null }),
    );

    expect(getJob(db, job.key)?.state).toBe("failed");
    expect(listRuns(db, job.key)).toHaveLength(1);
    expect(latestRun(db, job.key)?.result).toEqual({
      status: "failed",
      reason: "t3 thread send failed",
    });
  });
});
