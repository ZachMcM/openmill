import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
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
  type NewRun,
} from "@openmill/server/testing";
import type { DiscoveredPr } from "../github/discover.ts";
import type { NotificationPayload } from "../notifier/types.ts";
import type { SessionState } from "../runner/types.ts";
import { isTracked } from "../runner/session-watcher.ts";
import type { MillDeps } from "./context.ts";
import { showJobById } from "./actions.ts";
import { SESSION_OPEN_REASON } from "./lifecycle.ts";
import { TEST_WORKER_ID, makeMillDeps } from "./test-helpers.ts";
import { applyGoneSession, applySession } from "./session-state.ts";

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

// The status openmill last acted on, and the ones a later turn reports.
const ACTED_AT = new Date(1_765_000_000_000);
const NEXT_TURN_AT = new Date(1_765_000_060_000);
const LATER_AT = new Date(1_765_000_120_000);

const PR_URL = "https://github.com/org/repo/pull/42";

function makeDeps(pr?: DiscoveredPr, notified: NotificationPayload[] = []): MillDeps {
  return makeMillDeps({
    db,
    github: { findPr: async () => pr },
    notifier: (payload) => notified.push(payload),
  });
}

function makeSession(overrides: Partial<SessionState> = {}): SessionState {
  return {
    threadId: "t-1",
    status: "error",
    statusUpdatedAt: ACTED_AT,
    pendingRequestCount: 0,
    pendingBackgroundTasks: 0,
    error: "Claude API rate limit reached",
    ...overrides,
  };
}

function addFailedJob(run: Partial<NewRun> = {}) {
  const job = insertJob(db, {
    id: "job-1",
    repoId: "/repo",
    repoPath: "/repo",
    targetKind: "prompt",
    targetRef: "fix the bug",
    branchName: "openmill/job-1",
    worktreePath: "/worktrees/job-1",
    runner: "rex",
    workerId: TEST_WORKER_ID,
    state: "failed",
    threadId: "t-1",
    prUrl: null,
  });

  insertRun(db, {
    jobKey: job.key,
    effort: "medium",
    kind: "feature",
    threadId: "t-1",
    statusAt: ACTED_AT,
    endedAt: ACTED_AT,
    result: { status: "failed", reason: "Claude API rate limit reached" },
    ...run,
  });

  return job;
}

describe("failed session recovery", () => {
  it("tracks failed jobs only when they have a threadId", () => {
    const withThread = addFailedJob();
    const withoutThread = insertJob(db, {
      id: "job-2",
      repoId: "/repo",
      repoPath: "/repo",
      targetKind: "prompt",
      targetRef: "fix",
      branchName: "openmill/job-2",
      worktreePath: "/worktrees/job-2",
      runner: "rex",
      workerId: TEST_WORKER_ID,
      state: "failed",
      threadId: null,
    });
    const ctx = makeDeps();

    expect(isTracked(ctx.state.getJob(withThread.key)!)).toBe(true);
    expect(isTracked(ctx.state.getJob(withoutThread.key)!)).toBe(false);
  });

  it("moves a failed job back to running with a fresh open run when the session resumes", async () => {
    const job = addFailedJob();
    const ctx = makeDeps();

    await applySession(
      ctx,
      job.key,
      makeSession({ status: "running", statusUpdatedAt: NEXT_TURN_AT, error: null }),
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
      statusAt: NEXT_TURN_AT,
      endedAt: null,
      result: null,
    });
  });

  it("finishes a failed feature job when a newer turn completed with a PR between polls", async () => {
    const job = addFailedJob();
    const ctx = makeDeps({ url: PR_URL, title: "Add OAuth", state: "OPEN" });

    await applySession(
      ctx,
      job.key,
      makeSession({
        status: "done",
        statusUpdatedAt: NEXT_TURN_AT,
        error: null,
      }),
    );

    const updated = getJob(db, job.key);
    const run = latestRun(db, job.key);

    expect(updated?.state).toBe("done");
    expect(updated?.prUrl).toBe(PR_URL);
    expect(run?.statusAt).toEqual(NEXT_TURN_AT);
    expect(run?.result).toEqual({ status: "done" });
  });

  it("adopts a PR opened by hand while the session stays unchanged", async () => {
    const job = addFailedJob();
    const session = makeSession();

    await applySession(makeDeps(), job.key, session);
    expect(getJob(db, job.key)).toMatchObject({ state: "failed", prUrl: null });

    await applySession(
      makeDeps({ url: PR_URL, title: "Add OAuth", state: "OPEN" }),
      job.key,
      session,
    );
    expect(getJob(db, job.key)).toMatchObject({ state: "done", prUrl: PR_URL });
  });

  it("stays failed on an unchanged session and records a new failure without looping", async () => {
    const job = addFailedJob();
    const ctx = makeDeps();

    await applySession(ctx, job.key, makeSession());
    expect(getJob(db, job.key)?.state).toBe("failed");
    expect(listRuns(db, job.key)).toHaveLength(1);

    await applySession(
      ctx,
      job.key,
      makeSession({ statusUpdatedAt: NEXT_TURN_AT, error: "still rate limited" }),
    );
    expect(getJob(db, job.key)?.state).toBe("failed");
    expect(listRuns(db, job.key)).toHaveLength(2);
    expect(latestRun(db, job.key)?.result).toEqual({
      status: "failed",
      reason: "still rate limited",
    });

    await applySession(
      ctx,
      job.key,
      makeSession({ statusUpdatedAt: NEXT_TURN_AT, error: "still rate limited" }),
    );
    expect(listRuns(db, job.key)).toHaveLength(2);
  });

  it("does not treat a prior idle turn as newer when the failed run never got a status", async () => {
    const job = addFailedJob({
      statusAt: null,
      deliveredAt: NEXT_TURN_AT,
      result: { status: "failed", reason: "rex send failed" },
    });
    const ctx = makeDeps();

    await applySession(ctx, job.key, makeSession({ status: "done", error: null }));

    expect(getJob(db, job.key)?.state).toBe("failed");
    expect(listRuns(db, job.key)).toHaveLength(1);
    expect(latestRun(db, job.key)?.result).toEqual({
      status: "failed",
      reason: "rex send failed",
    });
  });
});

function addSessionJob(state: "running" | "needs_input") {
  const job = insertJob(db, {
    id: "job-1",
    repoId: "/repo",
    repoPath: "/repo",
    targetKind: "prompt",
    targetRef: "fix the bug",
    branchName: "openmill/job-1",
    worktreePath: "/worktrees/job-1",
    runner: "rex",
    workerId: TEST_WORKER_ID,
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
    statusAt: ACTED_AT,
    startedAt: ACTED_AT,
    result: state === "needs_input" ? { status: "needs_input", reason: "ready" } : null,
  });

  return job;
}

const doneSession = makeSession({ status: "done", error: null });

describe("session left open by a user", () => {
  it("returns the job to done once the session settles", async () => {
    const job = addSessionJob("needs_input");

    updateJob(db, job.key, { prUrl: PR_URL, blockedReason: SESSION_OPEN_REASON });
    await applySession(makeDeps(), job.key, doneSession);

    expect(getJob(db, job.key)).toMatchObject({ state: "done", blockedReason: null });
  });
});

describe("PR discovery", () => {
  it("moves a failed job whose PR was already merged to merged without announcing it", async () => {
    const job = addFailedJob();
    const notified: NotificationPayload[] = [];

    await applySession(
      makeDeps({ url: PR_URL, title: "Add OAuth", state: "MERGED" }, notified),
      job.key,
      makeSession(),
    );

    expect(getJob(db, job.key)).toMatchObject({ state: "merged", prUrl: PR_URL });
    expect(latestRun(db, job.key)?.endedAt).not.toBeNull();
    expect(notified).toEqual([]);
  });

  it("finishes an interactive needs_input job whose PR is open and ready for review", async () => {
    const job = addSessionJob("needs_input");
    const notified: NotificationPayload[] = [];

    await applySession(
      makeDeps({ url: PR_URL, title: "Add OAuth", state: "OPEN" }, notified),
      job.key,
      doneSession,
    );

    expect(getJob(db, job.key)).toMatchObject({ state: "done", prUrl: PR_URL });
    expect(latestRun(db, job.key)?.result).toEqual({ status: "done" });
    expect(notified.map((payload) => payload.event)).toEqual(["pr_opened"]);
  });

  it("moves a needs_input job whose PR was already merged to merged", async () => {
    const job = addSessionJob("needs_input");
    const notified: NotificationPayload[] = [];

    await applySession(
      makeDeps({ url: PR_URL, title: "Add OAuth", state: "MERGED" }, notified),
      job.key,
      doneSession,
    );

    expect(getJob(db, job.key)).toMatchObject({ state: "merged", prUrl: PR_URL });
    expect(latestRun(db, job.key)?.endedAt).not.toBeNull();
    expect(notified).toEqual([]);
  });

  it("finishes a settled run whose PR is open and ready for review", async () => {
    const job = addSessionJob("running");

    await applySession(
      makeDeps({ url: PR_URL, title: "Add OAuth", state: "OPEN" }),
      job.key,
      doneSession,
    );

    expect(getJob(db, job.key)).toMatchObject({ state: "done", prUrl: PR_URL });
    expect(latestRun(db, job.key)?.result).toEqual({ status: "done" });
  });

  it("moves a settled run whose PR was already merged to merged", async () => {
    const job = addSessionJob("running");
    const notified: NotificationPayload[] = [];

    await applySession(
      makeDeps({ url: PR_URL, title: "Add OAuth", state: "MERGED" }, notified),
      job.key,
      doneSession,
    );

    expect(getJob(db, job.key)).toMatchObject({ state: "merged", prUrl: PR_URL });
    expect(latestRun(db, job.key)?.result).toEqual({ status: "done" });
    expect(notified).toEqual([]);
  });
});

function createRepoWithUnpushedCommit(): { worktreePath: string; startSha: string } {
  const dir = mkdtempSync(join(tmpdir(), "openmill-session-state-"));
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
    repoId: "/repo",
    repoPath: "/repo",
    targetKind: "prompt",
    targetRef: "fix the bug",
    branchName: "openmill/job-1",
    worktreePath,
    runner: "rex",
    workerId: TEST_WORKER_ID,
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
    statusAt: ACTED_AT,
    startedAt: ACTED_AT,
  });

  return job;
}

function manualTurn(overrides: Partial<SessionState> = {}): SessionState {
  return { ...doneSession, statusUpdatedAt: NEXT_TURN_AT, ...overrides };
}

function runGit(cwd: string, ...args: string[]) {
  return execFileSync("git", args, { cwd });
}

describe("a turn the user starts on a done job", () => {
  const endedRun = { startedAt: ACTED_AT, statusAt: ACTED_AT, endedAt: ACTED_AT } as const;

  function addDoneJob(worktreePath: string, run?: Partial<NewRun>) {
    const job = insertJob(db, {
      id: "job-1",
      repoId: "/repo",
      repoPath: "/repo",
      targetKind: "prompt",
      targetRef: "fix the bug",
      branchName: "openmill/job-1",
      worktreePath,
      runner: "rex",
      workerId: TEST_WORKER_ID,
      state: "done",
      threadId: "t-1",
      prUrl: PR_URL,
    });

    if (run) {
      insertRun(db, { jobKey: job.key, result: { status: "done" }, ...endedRun, ...run });
    }

    return job;
  }

  it.each([
    ["its first run", { kind: "feature" }, "push"],
    ["a follow-up", { kind: "followup", gate: "closed" }, "push"],
    ["no runs", undefined, "push"],
    ["its first run", { kind: "feature" }, "discard"],
  ] as const)("waits for a push after %s (%#)", async (_after, run, next) => {
    const { worktreePath, startSha } = createRepoWithUnpushedCommit();
    const job = addDoneJob(worktreePath, run && { ...run, startSha });
    const notified: NotificationPayload[] = [];
    const ctx = makeDeps(undefined, notified);
    const settled = manualTurn();

    await applySession(ctx, job.key, manualTurn({ status: "running" }));
    await applySession(ctx, job.key, settled);
    await applySession(ctx, job.key, settled);
    expect(getJob(db, job.key)?.state).toBe("awaiting_push");
    expect(notified.map(({ event }) => event)).toEqual(["followup_ready"]);

    // Another turn that doesn't push ends up waiting again.
    await applySession(ctx, job.key, manualTurn({ status: "running", statusUpdatedAt: LATER_AT }));
    expect(getJob(db, job.key)?.state).toBe("running");
    await applySession(ctx, job.key, manualTurn({ statusUpdatedAt: LATER_AT }));
    expect(getJob(db, job.key)?.state).toBe("awaiting_push");

    if (next === "push") {
      runGit(worktreePath, "push", "origin", "openmill/job-1");
    } else {
      runGit(worktreePath, "reset", "--hard", "origin/openmill/job-1");
    }

    await applySession(ctx, job.key, manualTurn({ statusUpdatedAt: LATER_AT }));
    expect(getJob(db, job.key)?.state).toBe("done");

    expect(listRuns(db, job.key).map(({ endedAt }) => endedAt)).toEqual(run ? [ACTED_AT] : []);
  });

  it("asks the question of a turn it never saw, even without a run", async () => {
    const { worktreePath } = createRepoWithUnpushedCommit();
    const job = addDoneJob(worktreePath);

    updateJob(db, job.key, { state: "awaiting_push", pendingInputReason: "Which one?" });
    await applySession(makeDeps(), job.key, manualTurn());
    expect(getJob(db, job.key)).toMatchObject({
      state: "needs_input",
      blockedReason: "Which one?",
    });
  });

  it("doesn't land an earlier restack again", async () => {
    const { worktreePath, startSha } = createRepoWithUnpushedCommit();
    const restack = { base: "openmill/job-1", cut: startSha };
    const job = addDoneJob(worktreePath, { kind: "restack", startSha, restack });
    const ctx = makeDeps();

    await applySession(ctx, job.key, manualTurn({ status: "running" }));
    await applySession(ctx, job.key, manualTurn());
    runGit(worktreePath, "push", "origin", "openmill/job-1");
    await applySession(ctx, job.key, manualTurn());

    expect(getJob(db, job.key)).toMatchObject({ state: "done", prBaseBranch: null });
  });

  it("shows that uncommitted changes need input until the next turn starts", async () => {
    const { worktreePath } = createRepoWithUnpushedCommit();
    const job = addDoneJob(worktreePath, { kind: "feature" });
    const ctx = makeDeps();

    writeFileSync(join(worktreePath, "file.txt"), "unfinished\n");
    await applySession(ctx, job.key, manualTurn({ status: "running" }));
    await applySession(ctx, job.key, manualTurn());

    expect(await showJobById(ctx, job.id, job.repoId)).toMatchObject({
      state: "needs_input",
      reason: "the agent stopped with uncommitted changes",
      lastResult: { status: "done" },
    });
    expect(isTracked(ctx.state.getJob(job.key)!)).toBe(true);

    await applySession(ctx, job.key, manualTurn({ status: "running", statusUpdatedAt: LATER_AT }));

    expect(await showJobById(ctx, job.id, job.repoId)).toMatchObject({
      state: "running",
      reason: null,
    });
  });

  it("still waits for the push when the session closes", async () => {
    const { worktreePath } = createRepoWithUnpushedCommit();
    const job = addDoneJob(worktreePath);
    const ctx = makeDeps();

    await applySession(ctx, job.key, manualTurn({ status: "running" }));
    await applyGoneSession(ctx, job.key, "t-1");
    expect(getJob(db, job.key)?.state).toBe("awaiting_push");

    runGit(worktreePath, "push", "origin", "openmill/job-1");
    await applyGoneSession(ctx, job.key, "t-1");
    expect(getJob(db, job.key)?.state).toBe("done");
  });
});

describe("awaiting_push", () => {
  it("runs a turn the user starts, then returns to awaiting_push if nothing was pushed", async () => {
    const { worktreePath, startSha } = createRepoWithUnpushedCommit();
    const job = addAwaitingPushJob(worktreePath, startSha);
    const notified: NotificationPayload[] = [];
    const ctx = makeDeps(undefined, notified);

    await applySession(ctx, job.key, manualTurn({ status: "running" }));

    expect(getJob(db, job.key)?.state).toBe("running");
    expect(latestRun(db, job.key)).toMatchObject({
      gate: "closed",
      endedAt: null,
      statusAt: NEXT_TURN_AT,
    });
    expect(notified).toEqual([]);

    await applySession(ctx, job.key, manualTurn());

    expect(getJob(db, job.key)?.state).toBe("awaiting_push");
    expect(latestRun(db, job.key)).toMatchObject({ gate: "closed", endedAt: null });
    expect(listRuns(db, job.key)).toHaveLength(1);
    expect(notified.map((payload) => payload.event)).toEqual(["followup_ready"]);

    await applySession(ctx, job.key, manualTurn());

    expect(getJob(db, job.key)?.state).toBe("awaiting_push");
    expect(notified).toHaveLength(1);
  });

  it("finishes the follow-up when the user's turn pushes", async () => {
    const { worktreePath, startSha } = createRepoWithUnpushedCommit();
    const job = addAwaitingPushJob(worktreePath, startSha);

    await applySession(makeDeps(), job.key, manualTurn({ status: "running" }));
    expect(getJob(db, job.key)?.state).toBe("running");

    execFileSync("git", ["push", "origin", "openmill/job-1"], { cwd: worktreePath });
    await applySession(makeDeps(), job.key, manualTurn());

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
    await applySession(makeDeps(), job.key, manualTurn(), async () => {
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

  it("asks for input when the user's turn is blocked, then picks the turn up again", async () => {
    const { worktreePath, startSha } = createRepoWithUnpushedCommit();
    const job = addAwaitingPushJob(worktreePath, startSha);

    await applySession(
      makeDeps(),
      job.key,
      manualTurn({
        status: "running",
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

    await applySession(makeDeps(), job.key, manualTurn({ status: "running" }));
    expect(getJob(db, job.key)?.state).toBe("running");

    await applySession(makeDeps(), job.key, manualTurn());
    expect(getJob(db, job.key)?.state).toBe("awaiting_push");
    expect(latestRun(db, job.key)).toMatchObject({ gate: "closed", endedAt: null, result: null });
  });

  it.each([
    [true, "done"],
    [false, "awaiting_push"],
  ])(
    "settles a blocked turn that ends before it's seen working again (pushed: %s)",
    async (pushed, state) => {
      const { worktreePath, startSha } = createRepoWithUnpushedCommit();
      const job = addAwaitingPushJob(worktreePath, startSha);

      await applySession(
        makeDeps(),
        job.key,
        manualTurn({ status: "running", pendingRequestCount: 1 }),
      );
      expect(getJob(db, job.key)?.state).toBe("needs_input");

      if (pushed) {
        execFileSync("git", ["push", "origin", "openmill/job-1"], { cwd: worktreePath });
      }

      await applySession(makeDeps(), job.key, manualTurn({ statusUpdatedAt: LATER_AT }));

      expect(getJob(db, job.key)?.state).toBe(state);
      expect(latestRun(db, job.key)?.gate).toBe("closed");
    },
  );

  it("fails when the user's turn errors between polls", async () => {
    const { worktreePath, startSha } = createRepoWithUnpushedCommit();
    const job = addAwaitingPushJob(worktreePath, startSha);

    await applySession(makeDeps(), job.key, manualTurn({ status: "error", error: "rate limited" }));

    expect(getJob(db, job.key)?.state).toBe("failed");
    expect(latestRun(db, job.key)?.result).toEqual({ status: "failed", reason: "rate limited" });
  });

  it("asks for input when the user's turn leaves uncommitted changes", async () => {
    const { worktreePath, startSha } = createRepoWithUnpushedCommit();
    const job = addAwaitingPushJob(worktreePath, startSha);

    writeFileSync(join(worktreePath, "file.txt"), "uncommitted\n");
    await applySession(makeDeps(), job.key, manualTurn());

    expect(getJob(db, job.key)?.state).toBe("needs_input");
    expect(latestRun(db, job.key)).toMatchObject({ gate: "closed", endedAt: null });

    const notified: NotificationPayload[] = [];

    await applySession(makeDeps(undefined, notified), job.key, manualTurn());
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
    await ctx.state.refresh();

    if (origin === "past") {
      git("push", "origin", `${commitTree(pushedSha, "suggestion")}:refs/heads/openmill/job-1`);
    }

    git("reset", "--hard", "origin/openmill/job-1");
    await applySession(ctx, job.key, doneSession);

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

    await applySession(makeDeps(), job.key, doneSession);

    expect(getJob(db, job.key)?.state).toBe("awaiting_push");
    expect(latestRun(db, job.key)).toMatchObject({ gate: "closed", endedAt: null });
  });

  it("completes the follow-up when the branch is pushed by hand and the session settles", async () => {
    const { worktreePath, startSha } = createRepoWithUnpushedCommit();
    const job = addAwaitingPushJob(worktreePath, startSha);

    execFileSync("git", ["push", "origin", "openmill/job-1"], { cwd: worktreePath });

    await applySession(makeDeps(), job.key, manualTurn());

    expect(getJob(db, job.key)?.state).toBe("done");
    expect(latestRun(db, job.key)).toMatchObject({
      statusAt: NEXT_TURN_AT,
      result: { status: "done" },
    });
    expect(latestRun(db, job.key)?.endedAt).not.toBeNull();
  });

  it("completes the follow-up when the branch is pushed manually from the terminal", async () => {
    const { worktreePath, startSha } = createRepoWithUnpushedCommit();
    const job = addAwaitingPushJob(worktreePath, startSha);

    execFileSync("git", ["push", "origin", "openmill/job-1"], { cwd: worktreePath });

    await applySession(makeDeps(), job.key, doneSession);

    expect(getJob(db, job.key)?.state).toBe("done");
    expect(latestRun(db, job.key)?.result).toEqual({ status: "done" });
    expect(latestRun(db, job.key)?.endedAt).not.toBeNull();
  });
});
