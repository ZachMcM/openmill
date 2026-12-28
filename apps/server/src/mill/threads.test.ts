import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  getJob,
  insertJob,
  insertRun,
  latestRun,
  listRuns,
  openDb,
  updateJob,
  updateRun,
  type Db,
} from "@openmill/db";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { DiscoveredPr } from "../github/discover.ts";
import type { NotificationPayload } from "../notifier/types.ts";
import type { ThreadState } from "../runner/types.ts";
import { isTracked } from "../runner/thread-watcher.ts";
import type { MillDeps } from "./context.ts";
import { SESSION_OPEN_REASON } from "./lifecycle.ts";
import { makeMillDeps } from "./test-helpers.ts";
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

function makeDeps(pr?: DiscoveredPr, notified: NotificationPayload[] = []): MillDeps {
  return makeMillDeps({
    db,
    github: { findPr: async () => pr },
    notifier: (payload) => notified.push(payload),
  });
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
    const ctx = makeDeps();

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
    const ctx = makeDeps({ url: PR_URL, title: "Add OAuth", state: "OPEN" });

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

    await applyThread(makeDeps(), job.key, thread);
    expect(getJob(db, job.key)).toMatchObject({ state: "failed", prUrl: null });

    await applyThread(
      makeDeps({ url: PR_URL, title: "Add OAuth", state: "OPEN" }),
      job.key,
      thread,
    );
    expect(getJob(db, job.key)).toMatchObject({ state: "done", prUrl: PR_URL });
  });

  it("stays failed on an unchanged idle thread and records a new failure without looping", async () => {
    const job = addFailedJob();
    const ctx = makeDeps();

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
    const ctx = makeDeps();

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
    await applyThread(makeDeps(), job.key, idleThread);

    expect(getJob(db, job.key)).toMatchObject({ state: "done", blockedReason: null });
  });
});

describe("PR discovery", () => {
  it("moves a failed job whose PR was already merged to merged without announcing it", async () => {
    const job = addFailedJob();
    const notified: NotificationPayload[] = [];

    await applyThread(
      makeDeps({ url: PR_URL, title: "Add OAuth", state: "MERGED" }, notified),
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
      makeDeps({ url: PR_URL, title: "Add OAuth", state: "OPEN" }, notified),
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
      makeDeps({ url: PR_URL, title: "Add OAuth", state: "MERGED" }, notified),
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
      makeDeps({ url: PR_URL, title: "Add OAuth", state: "OPEN" }),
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
      makeDeps({ url: PR_URL, title: "Add OAuth", state: "MERGED" }, notified),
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

function manualTurn(worktreePath: string, overrides: Partial<ThreadState> = {}): ThreadState {
  return makeThread({ ...idleThread, latestRunId: "run:2", worktreePath, ...overrides });
}

describe("awaiting_push", () => {
  it("runs a turn the user starts, then returns to awaiting_push if nothing was pushed", async () => {
    const { worktreePath, startSha } = createRepoWithUnpushedCommit();
    const job = addAwaitingPushJob(worktreePath, startSha);
    const notified: NotificationPayload[] = [];
    const ctx = makeDeps(undefined, notified);

    await applyThread(ctx, job.key, manualTurn(worktreePath, { status: "running" }));

    expect(getJob(db, job.key)?.state).toBe("running");
    expect(latestRun(db, job.key)).toMatchObject({
      gate: "closed",
      endedAt: null,
      runnerRunId: "run:2",
    });
    expect(notified).toEqual([]);

    await applyThread(ctx, job.key, manualTurn(worktreePath));

    expect(getJob(db, job.key)?.state).toBe("awaiting_push");
    expect(latestRun(db, job.key)).toMatchObject({ gate: "closed", endedAt: null });
    expect(listRuns(db, job.key)).toHaveLength(1);
    expect(notified.map((payload) => payload.event)).toEqual(["followup_ready"]);

    await applyThread(ctx, job.key, manualTurn(worktreePath));

    expect(getJob(db, job.key)?.state).toBe("awaiting_push");
    expect(notified).toHaveLength(1);
  });

  it("finishes the follow-up when the user's turn pushes", async () => {
    const { worktreePath, startSha } = createRepoWithUnpushedCommit();
    const job = addAwaitingPushJob(worktreePath, startSha);

    await applyThread(makeDeps(), job.key, manualTurn(worktreePath, { status: "running" }));
    expect(getJob(db, job.key)?.state).toBe("running");

    execFileSync("git", ["push", "origin", "openmill/job-1"], { cwd: worktreePath });
    await applyThread(makeDeps(), job.key, manualTurn(worktreePath));

    expect(getJob(db, job.key)?.state).toBe("done");
    expect(latestRun(db, job.key)?.result).toEqual({ status: "done" });
    expect(latestRun(db, job.key)?.endedAt).not.toBeNull();
  });

  it("records the agent's replies before the job is done, so they can't start another run", async () => {
    const { worktreePath, startSha } = createRepoWithUnpushedCommit();
    const job = addAwaitingPushJob(worktreePath, startSha);
    const trigger = {
      reviewId: "r1",
      threads: ["t1", "t2"],
      checks: [],
      headSha: startSha,
      threadComments: { t1: "c1", t2: "c2" },
    };
    const states: Array<string | undefined> = [];

    updateRun(db, latestRun(db, job.key)!.id, { trigger });
    execFileSync("git", ["push", "origin", "openmill/job-1"], { cwd: worktreePath });
    await applyThread(makeDeps(), job.key, manualTurn(worktreePath), async () => {
      states.push(getJob(db, job.key)?.state);

      return {
        state: "OPEN",
        headSha: startSha,
        checks: { state: null, checks: [] },
        unresolvedThreads: ["t1", "t2"],
        heldThreads: [],
        latestReviewId: "r2",
        threadComments: { t1: "agent-reply", t2: "reviewer-reply" },
        changesRequestedReviewId: null,
        viewerThreads: ["t1"],
      };
    });

    expect(states).toEqual(["running"]);
    expect(getJob(db, job.key)?.state).toBe("done");
    expect(latestRun(db, job.key)?.trigger).toEqual({
      ...trigger,
      handledComments: { t1: "agent-reply" },
    });
  });

  it.each(["running", "waiting"])(
    "asks for input when the user's turn is blocked and the thread reports %s",
    async (status) => {
      const { worktreePath, startSha } = createRepoWithUnpushedCommit();
      const job = addAwaitingPushJob(worktreePath, startSha);

      await applyThread(
        makeDeps(),
        job.key,
        manualTurn(worktreePath, {
          status,
          pendingRequestCount: 1,
          pendingRequestReason: "Allow git push?",
        }),
      );

      expect(getJob(db, job.key)?.state).toBe("needs_input");
      expect(latestRun(db, job.key)).toMatchObject({
        gate: "closed",
        endedAt: null,
        result: { status: "needs_input", reason: "Allow git push?" },
      });

      await applyThread(makeDeps(), job.key, manualTurn(worktreePath, { status: "running" }));
      expect(getJob(db, job.key)?.state).toBe("running");

      await applyThread(makeDeps(), job.key, manualTurn(worktreePath));
      expect(getJob(db, job.key)?.state).toBe("awaiting_push");
      expect(latestRun(db, job.key)).toMatchObject({ gate: "closed", endedAt: null, result: null });
    },
  );

  it.each([
    [true, "done"],
    [false, "awaiting_push"],
  ])(
    "settles a blocked turn that ends before it's seen working again (pushed: %s)",
    async (pushed, state) => {
      const { worktreePath, startSha } = createRepoWithUnpushedCommit();
      const job = addAwaitingPushJob(worktreePath, startSha);

      await applyThread(
        makeDeps(),
        job.key,
        manualTurn(worktreePath, { status: "waiting", pendingRequestCount: 1 }),
      );
      expect(getJob(db, job.key)?.state).toBe("needs_input");

      if (pushed) {
        execFileSync("git", ["push", "origin", "openmill/job-1"], { cwd: worktreePath });
      }

      await applyThread(makeDeps(), job.key, manualTurn(worktreePath));

      expect(getJob(db, job.key)?.state).toBe(state);
      expect(latestRun(db, job.key)?.gate).toBe("closed");
    },
  );

  it("fails when the user's turn errors between polls", async () => {
    const { worktreePath, startSha } = createRepoWithUnpushedCommit();
    const job = addAwaitingPushJob(worktreePath, startSha);

    await applyThread(
      makeDeps(),
      job.key,
      manualTurn(worktreePath, { status: "failed", error: "rate limited" }),
    );

    expect(getJob(db, job.key)?.state).toBe("failed");
    expect(latestRun(db, job.key)?.result).toEqual({ status: "failed", reason: "rate limited" });
  });

  it("asks for input when the user's turn leaves uncommitted changes", async () => {
    const { worktreePath, startSha } = createRepoWithUnpushedCommit();
    const job = addAwaitingPushJob(worktreePath, startSha);

    writeFileSync(join(worktreePath, "file.txt"), "uncommitted\n");
    await applyThread(makeDeps(), job.key, manualTurn(worktreePath));

    expect(getJob(db, job.key)?.state).toBe("needs_input");
    expect(latestRun(db, job.key)).toMatchObject({ gate: "closed", endedAt: null });

    const notified: NotificationPayload[] = [];

    await applyThread(makeDeps(undefined, notified), job.key, manualTurn(worktreePath));
    expect(getJob(db, job.key)?.state).toBe("needs_input");
    expect(notified).toEqual([]);
  });

  it.each([
    ["at", "where the run started"],
    ["past", "a commit someone else pushed"],
    ["behind", "before local commits the run started from"],
  ])("never lands a discarded restack when origin is %s startSha: %s", async (origin) => {
    const { worktreePath, startSha: pushedSha } = createRepoWithUnpushedCommit();
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: worktreePath, encoding: "utf8", stdio: "pipe" }).trim();
    const commitTree = (parent: string, message: string) =>
      git("commit-tree", `${parent}^{tree}`, "-p", parent, "-m", message);
    const startSha = origin === "behind" ? git("rev-parse", "HEAD") : pushedSha;
    const job = addAwaitingPushJob(worktreePath, startSha);
    // A new base that the branch never contains.
    const restack = { base: "main", cut: startSha, targetSha: commitTree(pushedSha, "new base") };
    const retargets: string[] = [];
    const reason = "local changes were discarded without pushing";
    const ctx = makeMillDeps({
      db,
      github: {
        editPrBase: async (_repo, _pr, base) => {
          retargets.push(base);
        },
      },
    });

    updateJob(db, job.key, { prBaseBranch: "parent", restack });
    updateRun(db, latestRun(db, job.key)!.id, { kind: "restack", restack });

    if (origin === "past") {
      git("push", "origin", `${commitTree(pushedSha, "suggestion")}:refs/heads/openmill/job-1`);
    }

    git("reset", "--hard", "origin/openmill/job-1");
    await applyThread(ctx, job.key, makeThread({ ...idleThread, worktreePath }));

    expect(getJob(db, job.key)).toMatchObject({
      state: "needs_input",
      blockedReason: reason,
      prBaseBranch: "parent",
      restack,
    });
    expect(latestRun(db, job.key)?.result).toEqual({ status: "needs_input", reason });
    expect(latestRun(db, job.key)?.endedAt).not.toBeNull();
    expect(retargets).toEqual([]);
  });

  it("stays awaiting_push when commits are pushed but the worktree is still dirty", async () => {
    const { worktreePath, startSha } = createRepoWithUnpushedCommit();
    const job = addAwaitingPushJob(worktreePath, startSha);

    execFileSync("git", ["push", "origin", "openmill/job-1"], { cwd: worktreePath });
    writeFileSync(join(worktreePath, "file.txt"), "uncommitted\n");

    await applyThread(makeDeps(), job.key, makeThread({ ...idleThread, worktreePath }));

    expect(getJob(db, job.key)?.state).toBe("awaiting_push");
    expect(latestRun(db, job.key)).toMatchObject({ gate: "closed", endedAt: null });
  });

  it("completes the follow-up when the branch is pushed from T3 Code and the thread settles", async () => {
    const { worktreePath, startSha } = createRepoWithUnpushedCommit();
    const job = addAwaitingPushJob(worktreePath, startSha);

    execFileSync("git", ["push", "origin", "openmill/job-1"], { cwd: worktreePath });

    await applyThread(
      makeDeps(),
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

    await applyThread(makeDeps(), job.key, makeThread({ ...idleThread, worktreePath }));

    expect(getJob(db, job.key)?.state).toBe("done");
    expect(latestRun(db, job.key)?.result).toEqual({ status: "done" });
    expect(latestRun(db, job.key)?.endedAt).not.toBeNull();
  });
});
