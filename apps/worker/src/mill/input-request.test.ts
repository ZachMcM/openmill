import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_CONFIG, conflictReason } from "@openmill/core";
import {
  getJob,
  insertJob,
  insertRun,
  latestRun,
  openDb,
  updateJob,
  type Db,
  type Job,
  type NewJob,
  type NewRun,
} from "@openmill/server/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { DiscoveredPr } from "../github/discover.ts";
import type { NotificationPayload } from "../notifier/types.ts";
import type { SessionLookup, SessionState } from "../runner/types.ts";
import { createPendingActionHandler } from "../worker/pending-actions.ts";
import { cancelJobById, detectHandFinished, requeueJobById, showJobById } from "./actions.ts";
import type { MillDeps } from "./context.ts";
import { createFollowupRunner } from "./followups.ts";
import { requestInput } from "./input-request.ts";
import { SESSION_OPEN_REASON } from "./lifecycle.ts";
import { applyMergeable, applyPrEvents } from "./pr-events.ts";
import { applyGoneSession, applySession } from "./session-state.ts";
import { TEST_WORKER_ID, makeMillDeps, makeRunner } from "./test-helpers.ts";

const PR_URL = "https://github.com/org/repo/pull/42";
const OPEN_PR: DiscoveredPr = { url: PR_URL, title: "Add OAuth", state: "OPEN" };
const BRANCH = "openmill/job-1";
const QUESTION = "Should sessions expire after 1 or 24 hours?";

// The status openmill last acted on, and the ones later turns report.
const ACTED_AT = new Date(1_765_000_000_000);
const TURN_AT = new Date(1_765_000_060_000);
const REPLY_AT = new Date(1_765_000_120_000);
const REPLY_DONE_AT = new Date(1_765_000_180_000);

let db: Db;
let dir: string;
let repo: string;
let worktree: string;
let notified: NotificationPayload[];

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
}

function initRepo(path: string): void {
  git(dir, "init", "-q", "-b", "main", path);
  git(path, "config", "user.email", "test@example.com");
  git(path, "config", "user.name", "Test");
  git(path, "commit", "-q", "--allow-empty", "-m", "base");
}

beforeEach(() => {
  db = openDb(":memory:");
  notified = [];
  dir = realpathSync(mkdtempSync(join(tmpdir(), "openmill-input-request-")));
  repo = join(dir, "repo");
  worktree = join(dir, "worktree");

  initRepo(repo);
  git(dir, "init", "-q", "--bare", "origin.git");
  git(repo, "remote", "add", "origin", join(dir, "origin.git"));
  git(repo, "worktree", "add", "-q", worktree, "-b", BRANCH);
  git(worktree, "push", "-q", "-u", "origin", BRANCH);
});

afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

function session(overrides: Partial<SessionState> = {}): SessionState {
  return {
    threadId: "t-1",
    status: "done",
    statusUpdatedAt: TURN_AT,
    pendingRequestCount: 0,
    pendingBackgroundTasks: 0,
    error: null,
    ...overrides,
  };
}

const working = session({ status: "running" });

function makeDeps(pr?: DiscoveredPr, live: SessionLookup = working): MillDeps {
  return makeMillDeps({
    db,
    runners: { rex: makeRunner({ show: async () => live }) },
    github: { findPr: async () => pr },
    notifier: (payload) => notified.push(payload),
  });
}

function addJob(job: Partial<NewJob> = {}, run: Partial<NewRun> = {}): Job {
  const inserted = insertJob(db, {
    id: "job-1",
    repoId: repo,
    repoPath: repo,
    targetKind: "prompt",
    targetRef: "add sessions",
    branchName: BRANCH,
    worktreePath: worktree,
    runner: "rex",
    workerId: TEST_WORKER_ID,
    state: "running",
    threadId: "t-1",
    ...job,
  });

  insertRun(db, { jobKey: inserted.key, statusAt: ACTED_AT, startedAt: ACTED_AT, ...run });

  return inserted;
}

function ask(ctx: MillDeps, reason = QUESTION, cwd = worktree) {
  return requestInput(ctx, { cwd, reason });
}

function events(): string[] {
  return notified.map(({ event }) => event);
}

const doneJob = [
  { state: "done", prUrl: PR_URL },
  { endedAt: ACTED_AT, result: { status: "done" } },
] as const;

describe("finding the job", () => {
  it("resolves subdirectories, and only records the latest reason", async () => {
    const job = addJob();
    const ctx = makeDeps();
    const nested = join(worktree, "src", "deep");

    mkdirSync(nested, { recursive: true });

    expect(await ask(ctx, "first", nested)).toEqual({ id: "job-1" });
    await ask(ctx);

    expect(getJob(db, job.key)).toMatchObject({
      state: "running",
      blockedReason: null,
      pendingInputReason: QUESTION,
    });
    expect(notified).toEqual([]);
  });

  it("rejects directories that aren't a job's worktree", async () => {
    const ctx = makeDeps();
    const nested = join(worktree, "vendor");

    addJob();
    initRepo(nested);

    await expect(ask(ctx, QUESTION, repo)).rejects.toMatchObject({ status: 404 });
    await expect(ask(ctx, QUESTION, nested)).rejects.toMatchObject({ status: 404 });
    await expect(ask(ctx, QUESTION, dir)).rejects.toMatchObject({ status: 400 });
  });

  it("rejects another clone at a removed worktree's path", async () => {
    addJob();
    git(repo, "worktree", "remove", "--force", worktree);
    initRepo(worktree);

    await expect(ask(makeDeps())).rejects.toMatchObject({ status: 404 });
  });

  it("needs the job's branch, but accepts it in the middle of a rebase", async () => {
    addJob();
    git(worktree, "checkout", "-q", "-b", "unrelated");
    await expect(ask(makeDeps())).rejects.toMatchObject({ status: 404 });

    git(worktree, "checkout", "-q", BRANCH);
    writeFileSync(join(worktree, "file.txt"), "ours\n");
    git(worktree, "add", ".");
    git(worktree, "commit", "-q", "-m", "ours");
    writeFileSync(join(repo, "file.txt"), "theirs\n");
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "theirs");
    expect(() => git(worktree, "rebase", "main")).toThrow("rebase");

    expect(await ask(makeDeps())).toEqual({ id: "job-1" });
  });

  it("rejects a worktree shared by active jobs, but ignores finished ones", async () => {
    const job = addJob();
    const other = addJob({ id: "job-2" });

    await expect(ask(makeDeps())).rejects.toMatchObject({
      status: 409,
      message: expect.stringContaining("job-1, job-2"),
    });
    expect(getJob(db, job.key)?.pendingInputReason).toBeNull();

    updateJob(db, other.key, { state: "cancelled" });
    expect(await ask(makeDeps())).toEqual({ id: "job-1" });
  });

  it("rejects jobs that have no turn to end", async () => {
    const job = addJob(...doneJob);

    for (const state of ["done", "running"]) {
      updateJob(db, job.key, { state });
      await expect(ask(makeDeps(undefined, session()))).rejects.toMatchObject({ status: 409 });
      await expect(ask(makeDeps(undefined, "gone"))).rejects.toMatchObject({ status: 409 });
    }

    for (const state of ["queued", "merged", "closed", "cancelled"]) {
      updateJob(db, job.key, { state });
      await expect(ask(makeDeps())).rejects.toMatchObject({ status: 409 });
    }

    expect(getJob(db, job.key)?.pendingInputReason).toBeNull();
  });
});

describe("asking a question", () => {
  it("survives the draft PR the same turn opened, until the user replies", async () => {
    const job = addJob();
    const ctx = makeDeps(OPEN_PR);

    await ask(ctx);
    await applySession(ctx, job.key, working);
    expect(getJob(db, job.key)?.state).toBe("running");

    await applySession(ctx, job.key, session());
    await applySession(ctx, job.key, session());

    expect(getJob(db, job.key)).toMatchObject({
      state: "needs_input",
      prUrl: PR_URL,
      prTitle: "Add OAuth",
    });
    expect((await showJobById(ctx, job.id, job.repoId)).reason).toBe(QUESTION);
    expect(events()).toEqual(["needs_input"]);

    await applySession(ctx, job.key, session({ status: "running", statusUpdatedAt: REPLY_AT }));
    expect(getJob(db, job.key)).toMatchObject({ state: "running", pendingInputReason: null });

    await applySession(ctx, job.key, session({ statusUpdatedAt: REPLY_DONE_AT }));
    expect(getJob(db, job.key)).toMatchObject({ state: "done", blockedReason: null });
    expect(events()).toEqual(["needs_input"]);
  });

  it("tracks a PR found later without clearing the question", async () => {
    const job = addJob();

    await ask(makeDeps());
    await applySession(makeDeps(), job.key, session());
    expect(getJob(db, job.key)).toMatchObject({ state: "needs_input", prUrl: null });

    const handOffCtx = makeDeps(OPEN_PR);
    const moved = await detectHandFinished(handOffCtx, [handOffCtx.state.getJob(job.key)!]);

    expect(moved.has(job.key)).toBe(true);
    expect(getJob(db, job.key)).toMatchObject({ state: "needs_input", prUrl: PR_URL });
    expect((await showJobById(handOffCtx, job.id, job.repoId)).reason).toBe(QUESTION);
    expect(events()).toEqual(["needs_input"]);
  });

  it("finishes once a reply nobody saw running ends, but not when the agent is only restored", async () => {
    const job = addJob();
    const ctx = makeDeps(OPEN_PR);

    await ask(ctx);
    await applySession(ctx, job.key, session());

    await applySession(ctx, job.key, session({ status: "idle", statusUpdatedAt: REPLY_AT }));
    expect(getJob(db, job.key)?.state).toBe("needs_input");

    await applySession(ctx, job.key, session({ statusUpdatedAt: REPLY_DONE_AT }));
    expect(getJob(db, job.key)).toMatchObject({ state: "done", pendingInputReason: null });
  });

  it("asks again when the reply's turn records the same question before openmill sees it", async () => {
    const job = addJob();
    const ctx = makeDeps(OPEN_PR);

    await ask(ctx);
    await applySession(ctx, job.key, session());
    await ask(ctx);
    await applySession(ctx, job.key, session({ status: "running", statusUpdatedAt: REPLY_AT }));
    expect(getJob(db, job.key)).toMatchObject({ state: "running", pendingInputReason: QUESTION });

    await applySession(ctx, job.key, session({ statusUpdatedAt: REPLY_DONE_AT }));
    expect(getJob(db, job.key)).toMatchObject({ state: "needs_input", blockedReason: QUESTION });
    expect(events()).toEqual(["needs_input", "needs_input"]);
  });

  it.each([
    ["seen working", [working, session()]],
    ["never seen working", [session()]],
  ])("asks from a turn on a done job that was %s", async (_, sessions) => {
    const job = addJob(...doneJob);
    const ctx = makeDeps();

    await ask(ctx);
    createFollowupRunner(ctx, { get: () => DEFAULT_CONFIG }).run();
    expect(getJob(db, job.key)?.state).toBe("done");

    for (const state of sessions) {
      await applySession(ctx, job.key, state);
    }

    expect(getJob(db, job.key)?.state).toBe("needs_input");
    expect((await showJobById(ctx, job.id, job.repoId)).reason).toBe(QUESTION);
    expect(events()).toEqual(["needs_input"]);
  });

  it("isn't mistaken for openmill's own reason with the same wording", async () => {
    const job = addJob({ prUrl: PR_URL });
    const ctx = makeDeps();

    await ask(ctx, SESSION_OPEN_REASON);
    await applySession(ctx, job.key, session());

    await applySession(ctx, job.key, session());
    expect(getJob(db, job.key)?.state).toBe("needs_input");

    await applyGoneSession(ctx, job.key, "t-1");
    expect(getJob(db, job.key)?.state).toBe("needs_input");
  });

  it("replaces the reason of a job openmill had already stopped", async () => {
    const job = addJob({ ...doneJob[0], state: "needs_input", blockedReason: SESSION_OPEN_REASON });
    const ctx = makeDeps();

    await ask(ctx);
    await applySession(ctx, job.key, working);
    await applySession(ctx, job.key, session());

    expect(getJob(db, job.key)).toMatchObject({ state: "needs_input", blockedReason: QUESTION });
  });

  it.each(["running", "needs_input", "awaiting_push", "done", "failed"])(
    "still asks when the session of a %s job closes first",
    async (state) => {
      const job = addJob({ state, prUrl: PR_URL });

      await ask(makeDeps());
      await applyGoneSession(makeDeps(), job.key, "t-1");

      expect(getJob(db, job.key)).toMatchObject({ state: "needs_input", blockedReason: QUESTION });
      expect(events()).toEqual(["needs_input"]);
    },
  );

  it.each([
    ["feature", null, "done"],
    ["followup", "closed", "awaiting_push"],
  ] as const)("resumes a failed %s job whose session closed first", async (kind, gate, state) => {
    const startSha = git(worktree, "rev-parse", "HEAD");
    const prUrl = kind === "feature" ? null : PR_URL;
    const job = addJob(
      { state: "failed", prUrl },
      { kind, gate, startSha, endedAt: ACTED_AT, result: { status: "failed" } },
    );

    await ask(makeDeps());
    await applyGoneSession(makeDeps(), job.key, "t-1");
    expect(getJob(db, job.key)?.state).toBe("needs_input");

    git(worktree, "commit", "-q", "--allow-empty", "-m", "fix");

    const replyAt = Date.now() + 60_000;
    const ctx = makeDeps(OPEN_PR);

    await applySession(
      ctx,
      job.key,
      session({ status: "running", statusUpdatedAt: new Date(replyAt) }),
    );
    await applySession(ctx, job.key, session({ statusUpdatedAt: new Date(replyAt + 1_000) }));

    expect(getJob(db, job.key)).toMatchObject({ state, prUrl: PR_URL });
  });

  it("asks before finishing an awaiting_push job whose branch is already pushed", async () => {
    const job = addJob({ state: "awaiting_push", prUrl: PR_URL }, { kind: "followup" });
    const ctx = makeDeps();

    await ask(ctx);
    // Idle hasn't lasted long enough to end the turn.
    await applySession(ctx, job.key, session({ status: "idle", statusUpdatedAt: new Date() }));
    expect(getJob(db, job.key)?.state).toBe("awaiting_push");

    await applySession(ctx, job.key, session({ status: "idle" }));
    expect(getJob(db, job.key)).toMatchObject({ state: "needs_input", blockedReason: QUESTION });
  });

  it("keeps a gated follow-up's push gate across the question", async () => {
    const startSha = git(worktree, "rev-parse", "HEAD");
    const job = addJob({ prUrl: PR_URL }, { kind: "followup", gate: "closed", startSha });
    const ctx = makeDeps();

    writeFileSync(join(worktree, "fix.txt"), "fix\n");
    git(worktree, "add", ".");
    git(worktree, "commit", "-q", "-m", "fix");
    await ask(ctx);
    await applySession(ctx, job.key, session());
    expect(getJob(db, job.key)?.state).toBe("needs_input");

    await applySession(ctx, job.key, session({ status: "running", statusUpdatedAt: REPLY_AT }));
    await applySession(ctx, job.key, session({ statusUpdatedAt: REPLY_DONE_AT }));
    expect(getJob(db, job.key)?.state).toBe("awaiting_push");
    expect(latestRun(db, job.key)).toMatchObject({ gate: "closed", endedAt: null });
  });

  it("isn't mistaken for a conflict that openmill clears itself", async () => {
    const job = addJob({ prBaseBranch: "main" });
    const ctx = makeDeps(OPEN_PR);

    await ask(ctx, conflictReason("main"));
    await applySession(ctx, job.key, session());
    await applyMergeable(ctx, job.key, true);

    expect(getJob(db, job.key)?.state).toBe("needs_input");
  });
});

describe("dropping a question", () => {
  it("fails the job when the turn errors", async () => {
    const job = addJob();
    const ctx = makeDeps(OPEN_PR);

    await ask(ctx);
    await applySession(ctx, job.key, session({ status: "error", error: "rate limited" }));

    expect(getJob(db, job.key)).toMatchObject({ state: "failed", pendingInputReason: null });
    expect(events()).toEqual(["failed"]);
  });

  // An older version moves a waiting job to done without clearing the question.
  it("drops a done job's question when no newer turn could have asked it", async () => {
    const job = addJob({ ...doneJob[0], pendingInputReason: QUESTION }, doneJob[1]);
    const ctx = makeDeps();

    const settled = session({ statusUpdatedAt: ACTED_AT });

    // The session was read just before the turn that asked the question.
    await applySession(ctx, job.key, settled);
    expect(getJob(db, job.key)?.pendingInputReason).toBe(QUESTION);

    await applySession(makeDeps(undefined, settled), job.key, settled);
    expect(getJob(db, job.key)).toMatchObject({ state: "done", pendingInputReason: null });
    expect(notified).toEqual([]);
  });

  it("requeues a job that is blocked on something else first", async () => {
    const job = addJob({ prUrl: PR_URL });
    const ctx = makeDeps();

    await ask(ctx);
    await applySession(ctx, job.key, session({ status: "running", pendingRequestCount: 1 }));
    expect(await requeueJobById(ctx, job.id, job.repoId, DEFAULT_CONFIG)).toEqual({
      state: "done",
    });
    expect(getJob(db, job.key)?.pendingInputReason).toBeNull();
  });

  it("requeues a failed job whose agent opened a PR and asked", async () => {
    const job = addJob({ state: "failed" }, { endedAt: ACTED_AT, result: { status: "failed" } });
    const ctx = makeDeps(OPEN_PR);

    await ask(ctx);
    expect(await requeueJobById(ctx, job.id, job.repoId, DEFAULT_CONFIG)).toEqual({
      state: "done",
    });
    expect(getJob(db, job.key)?.pendingInputReason).toBeNull();
  });

  it("requeues to done, even when that is what finds the PR", async () => {
    const job = addJob();

    await ask(makeDeps());
    await applySession(makeDeps(), job.key, session());

    expect(await requeueJobById(makeDeps(OPEN_PR), job.id, job.repoId, DEFAULT_CONFIG)).toEqual({
      state: "done",
    });
    expect(getJob(db, job.key)).toMatchObject({
      state: "done",
      prUrl: PR_URL,
      blockedReason: null,
      pendingInputReason: null,
    });
  });

  it.each(["merged", "closed"] as const)("stops showing it once the PR is %s", async (state) => {
    const job = addJob({ prUrl: PR_URL });
    const ctx = makeDeps();

    await ask(ctx);
    await applySession(ctx, job.key, session());
    expect((await showJobById(ctx, job.id, job.repoId)).reason).toBe(QUESTION);

    await applyPrEvents(ctx, job.key, [state], {
      state: "CLOSED",
      headSha: "abc",
      checks: { state: null, checks: [] },
      unresolvedThreads: [],
      heldThreads: [],
      latestReviewId: null,
      threadComments: {},
      changesRequestedReviewId: null,
    });
    expect(getJob(db, job.key)).toMatchObject({ state, pendingInputReason: null });
    expect((await showJobById(ctx, job.id, job.repoId)).reason).toBeNull();
  });

  it("drops one that was never asked when the job is cancelled", async () => {
    const job = addJob();
    const ctx = makeDeps();
    const pendingActions = createPendingActionHandler(ctx, { forget: () => {} });

    await ask(ctx);
    await cancelJobById(ctx, pendingActions, job.id, job.repoId);

    expect(getJob(db, job.key)).toMatchObject({ state: "cancelled", pendingInputReason: null });
  });
});
