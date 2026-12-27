import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_CONFIG, resolvePaths } from "@openmill/core";
import {
  getJob,
  insertJob,
  insertRun,
  latestRun,
  listRuns,
  openDb,
  updateJob,
  type Db,
} from "@openmill/db";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { GitHub } from "../github/client.ts";
import type { DiscoveredPr } from "../github/discover.ts";
import type { NotificationPayload } from "../notifier/types.ts";
import type { Runner, ThreadState } from "../runner/types.ts";
import { isTracked } from "../runner/thread-watcher.ts";
import type { MillContext } from "./context.ts";
import { SESSION_OPEN_REASON } from "./lifecycle.ts";
import { applyThread } from "./threads.ts";

let db: Db;
const tempDirs: string[] = [];

beforeEach(() => {
  db = openDb(":memory:");
});

afterEach(() => {
  db.close();

  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop() as string, { recursive: true, force: true });
  }
});

const PR_URL = "https://github.com/org/repo/pull/42";

function makeContext(pr?: DiscoveredPr, notified: NotificationPayload[] = []): MillContext {
  const github: GitHub = {
    findPr: async () => pr,
    viewPr: async () => {
      throw new Error("unexpected viewPr");
    },
    findOpenPr: async () => undefined,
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
    displayName: "T3 Code",
    ready: async () => ({ ok: true }),
    start: async () => {
      throw new Error("unexpected start");
    },
    send: async () => {
      throw new Error("unexpected send");
    },
    list: async () => [],
    show: async () => undefined,
    open: async () => ({}),
  };

  return {
    db,
    paths: resolvePaths(),
    runners: { t3: runner },
    github,
    log: () => {},
    debug: () => {},
    notifier: (payload) => notified.push(payload),
    config: { get: () => DEFAULT_CONFIG },
    preparing: new Set(),
    launches: new Set(),
    followups: new Set(),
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

function addFailedJob(
  runnerRunId: string | null = "run:1",
  reason = "Claude API rate limit reached",
) {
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
    runnerRunId,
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
      runnerRunId: "run:2",
      endedAt: null,
      result: null,
    });
  });

  it("finishes a failed feature job when a newer turn completed with a PR between polls", async () => {
    const job = addFailedJob();
    const ctx = makeContext({ url: PR_URL, title: "Add OAuth", state: "OPEN" });

    await applyThread(
      ctx,
      job.key,
      makeThread({
        status: "completed",
        latestRunId: "run:2",
        error: null,
      }),
    );

    const updated = getJob(db, job.key);
    const run = latestRun(db, job.key);

    expect(updated?.state).toBe("done");
    expect(updated?.prUrl).toBe(PR_URL);
    expect(run?.runnerRunId).toBe("run:2");
    expect(run?.result).toEqual({ status: "done" });
  });

  it("adopts its own branch's PR when the thread links another job's PR", async () => {
    const job = addFailedJob();
    const thread = makeThread({
      status: "completed",
      error: null,
      linkedPullRequestUrl: "https://github.com/org/repo/pull/41",
    });

    await applyThread(makeContext(), job.key, thread);
    expect(getJob(db, job.key)).toMatchObject({ state: "failed", prUrl: null });

    await applyThread(
      makeContext({ url: PR_URL, title: "Add OAuth", state: "OPEN" }),
      job.key,
      thread,
    );
    expect(getJob(db, job.key)).toMatchObject({ state: "done", prUrl: PR_URL });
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

  it("does not treat a prior idle turn as newer when the failed run has no runnerRunId", async () => {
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

function addSessionJob(state: "running" | "needs_input") {
  const job = insertJob(db, {
    id: "job-1",
    repoPath: "/repo",
    targetKind: "prompt",
    targetRef: "fix the bug",
    branchName: "openmill/job-1",
    worktreePath: "/worktrees/job-1",
    state,
    interactive: true,
    threadId: "t-1",
    prUrl: null,
  });

  insertRun(db, {
    jobKey: job.key,
    effort: "medium",
    kind: "feature",
    threadId: "t-1",
    runnerRunId: "run:1",
    startedAt: new Date(1_765_000_000_000),
    result: state === "needs_input" ? { status: "needs_input", reason: "ready" } : null,
  });

  return job;
}

const idleThread = makeThread({ status: "completed", error: null });

describe("session left open by a user", () => {
  it.each([
    SESSION_OPEN_REASON,
    "someone is still using the job's T3 Code thread; follow-ups start when it settles",
  ])("returns the job to done once the thread settles: %s", async (blockedReason) => {
    const job = addSessionJob("needs_input");

    updateJob(db, job.key, { prUrl: PR_URL, blockedReason });
    await applyThread(makeContext(), job.key, idleThread);

    expect(getJob(db, job.key)).toMatchObject({ state: "done", blockedReason: null });
  });
});

describe("PR discovery", () => {
  it("moves a failed job whose PR was already merged to merged without announcing it", async () => {
    const job = addFailedJob();
    const notified: NotificationPayload[] = [];

    await applyThread(
      makeContext({ url: PR_URL, title: "Add OAuth", state: "MERGED" }, notified),
      job.key,
      makeThread(),
    );

    expect(getJob(db, job.key)).toMatchObject({ state: "merged", prUrl: PR_URL });
    expect(latestRun(db, job.key)?.endedAt).not.toBeNull();
    expect(notified).toEqual([]);
  });

  it("finishes an interactive needs_input job whose PR is open and ready for review", async () => {
    const job = addSessionJob("needs_input");
    const notified: NotificationPayload[] = [];

    await applyThread(
      makeContext({ url: PR_URL, title: "Add OAuth", state: "OPEN" }, notified),
      job.key,
      idleThread,
    );

    expect(getJob(db, job.key)).toMatchObject({ state: "done", prUrl: PR_URL });
    expect(latestRun(db, job.key)?.result).toEqual({ status: "done" });
    expect(notified.map((payload) => payload.event)).toEqual(["pr_opened"]);
  });

  it("moves a needs_input job whose PR was already merged to merged", async () => {
    const job = addSessionJob("needs_input");
    const notified: NotificationPayload[] = [];

    await applyThread(
      makeContext({ url: PR_URL, title: "Add OAuth", state: "MERGED" }, notified),
      job.key,
      idleThread,
    );

    expect(getJob(db, job.key)).toMatchObject({ state: "merged", prUrl: PR_URL });
    expect(latestRun(db, job.key)?.endedAt).not.toBeNull();
    expect(notified).toEqual([]);
  });

  it("finishes a settled run whose PR is open and ready for review", async () => {
    const job = addSessionJob("running");

    await applyThread(
      makeContext({ url: PR_URL, title: "Add OAuth", state: "OPEN" }),
      job.key,
      idleThread,
    );

    expect(getJob(db, job.key)).toMatchObject({ state: "done", prUrl: PR_URL });
    expect(latestRun(db, job.key)?.result).toEqual({ status: "done" });
  });

  it("moves a settled run whose PR was already merged to merged", async () => {
    const job = addSessionJob("running");
    const notified: NotificationPayload[] = [];

    await applyThread(
      makeContext({ url: PR_URL, title: "Add OAuth", state: "MERGED" }, notified),
      job.key,
      idleThread,
    );

    expect(getJob(db, job.key)).toMatchObject({ state: "merged", prUrl: PR_URL });
    expect(latestRun(db, job.key)?.result).toEqual({ status: "done" });
    expect(notified).toEqual([]);
  });
});

function createRepoWithUnpushedCommit(): { worktreePath: string; startSha: string } {
  const dir = mkdtempSync(join(tmpdir(), "openmill-threads-"));
  const remote = join(dir, "origin.git");
  const worktreePath = join(dir, "worktree");

  tempDirs.push(dir);
  execFileSync("git", ["init", "--bare", remote]);
  execFileSync("git", ["init", "-b", "openmill/job-1", worktreePath]);
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: worktreePath });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: worktreePath });
  execFileSync("git", ["remote", "add", "origin", remote], { cwd: worktreePath });

  writeFileSync(join(worktreePath, "file.txt"), "base\n");
  execFileSync("git", ["add", "file.txt"], { cwd: worktreePath });
  execFileSync("git", ["commit", "-m", "base"], { cwd: worktreePath });
  execFileSync("git", ["push", "-u", "origin", "openmill/job-1"], { cwd: worktreePath });

  const startSha = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: worktreePath,
    encoding: "utf8",
  }).trim();

  writeFileSync(join(worktreePath, "file.txt"), "followup\n");
  execFileSync("git", ["add", "file.txt"], { cwd: worktreePath });
  execFileSync("git", ["commit", "-m", "followup"], { cwd: worktreePath });

  return { worktreePath, startSha };
}

function addAwaitingPushJob(worktreePath: string, startSha: string) {
  const job = insertJob(db, {
    id: "job-1",
    repoPath: "/repo",
    targetKind: "prompt",
    targetRef: "fix the bug",
    branchName: "openmill/job-1",
    worktreePath,
    state: "awaiting_push",
    threadId: "t-1",
    prUrl: PR_URL,
  });

  insertRun(db, {
    jobKey: job.key,
    effort: "medium",
    kind: "followup",
    gate: "closed",
    startSha,
    threadId: "t-1",
    runnerRunId: "run:1",
    startedAt: new Date(1_765_000_000_000),
  });

  return job;
}

describe("awaiting_push approval", () => {
  it("stays awaiting_push with a closed gate when a user sends a message in T3 Code", async () => {
    const { worktreePath, startSha } = createRepoWithUnpushedCommit();
    const job = addAwaitingPushJob(worktreePath, startSha);

    await applyThread(
      makeContext(),
      job.key,
      makeThread({
        status: "running",
        activeRunId: "run:2",
        latestRunId: "run:2",
        worktreePath,
        error: null,
      }),
    );

    expect(getJob(db, job.key)?.state).toBe("awaiting_push");
    expect(latestRun(db, job.key)).toMatchObject({ gate: "closed", endedAt: null });

    await applyThread(
      makeContext(),
      job.key,
      makeThread({
        status: "completed",
        activeRunId: null,
        latestRunId: "run:2",
        worktreePath,
        error: null,
      }),
    );

    expect(getJob(db, job.key)?.state).toBe("awaiting_push");
    expect(latestRun(db, job.key)).toMatchObject({ gate: "closed", endedAt: null });
  });

  it("stays awaiting_push when commits are pushed but the worktree is still dirty", async () => {
    const { worktreePath, startSha } = createRepoWithUnpushedCommit();
    const job = addAwaitingPushJob(worktreePath, startSha);

    execFileSync("git", ["push", "origin", "openmill/job-1"], { cwd: worktreePath });
    writeFileSync(join(worktreePath, "file.txt"), "uncommitted\n");

    await applyThread(makeContext(), job.key, makeThread({ ...idleThread, worktreePath }));

    expect(getJob(db, job.key)?.state).toBe("awaiting_push");
    expect(latestRun(db, job.key)).toMatchObject({ gate: "closed", endedAt: null });
  });

  it("completes the follow-up when the branch is pushed from T3 Code and the thread settles", async () => {
    const { worktreePath, startSha } = createRepoWithUnpushedCommit();
    const job = addAwaitingPushJob(worktreePath, startSha);

    execFileSync("git", ["push", "origin", "openmill/job-1"], { cwd: worktreePath });

    await applyThread(
      makeContext(),
      job.key,
      makeThread({ status: "completed", latestRunId: "run:2", worktreePath, error: null }),
    );

    expect(getJob(db, job.key)?.state).toBe("done");
    expect(latestRun(db, job.key)).toMatchObject({
      runnerRunId: "run:2",
      result: { status: "done" },
    });
    expect(latestRun(db, job.key)?.endedAt).not.toBeNull();
  });

  it("completes the follow-up when the branch is pushed manually from the terminal", async () => {
    const { worktreePath, startSha } = createRepoWithUnpushedCommit();
    const job = addAwaitingPushJob(worktreePath, startSha);

    execFileSync("git", ["push", "origin", "openmill/job-1"], { cwd: worktreePath });

    await applyThread(makeContext(), job.key, makeThread({ ...idleThread, worktreePath }));

    expect(getJob(db, job.key)?.state).toBe("done");
    expect(latestRun(db, job.key)?.result).toEqual({ status: "done" });
    expect(latestRun(db, job.key)?.endedAt).not.toBeNull();
  });
});
