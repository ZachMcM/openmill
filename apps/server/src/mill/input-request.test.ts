import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_CONFIG, type PrObservation } from "@openmill/core";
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
} from "@openmill/db";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { DiscoveredPr } from "../github/discover.ts";
import type { NotificationPayload } from "../notifier/types.ts";
import type { ThreadLookup, ThreadState } from "../runner/types.ts";
import { openJob, requeueJob } from "./actions.ts";
import type { MillDeps } from "./context.ts";
import { acknowledgeRequest, requestInput } from "./input-request.ts";
import { needsInput } from "./lifecycle.ts";
import { applyMergeable, applyPrEvents } from "./pr-events.ts";
import { makeMillDeps, makeRunner } from "./test-helpers.ts";
import { applyGoneSession, applyThread } from "./threads.ts";

const PR_URL = "https://github.com/org/repo/pull/42";
const BRANCH = "openmill/job-1";
const OPEN_PR: DiscoveredPr = { url: PR_URL, title: "Add OAuth", state: "OPEN" };
const REASON = "Keep the old endpoint?";

let db: Db;
let dir: string;
let repo: string;
let worktree: string;
let pr: DiscoveredPr | undefined;
let session: ThreadLookup;
let notified: NotificationPayload[];
let ctx: MillDeps;

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
}

beforeEach(() => {
  db = openDb(":memory:");
  dir = realpathSync(mkdtempSync(join(tmpdir(), "openmill-input-")));
  repo = join(dir, "repo");
  worktree = join(dir, "worktree");
  pr = undefined;
  notified = [];
  session = thread("done");
  ctx = makeMillDeps({
    db,
    runners: { rex: makeRunner({ show: async () => session }) },
    github: { findPr: async () => pr },
    notifier: (payload) => notified.push(payload),
  });

  git(dir, "init", "-q", "--bare", "origin.git");
  git(dir, "init", "-q", "-b", "main", repo);
  git(repo, "config", "user.email", "test@example.com");
  git(repo, "config", "user.name", "Test");
  git(repo, "remote", "add", "origin", join(dir, "origin.git"));
  git(repo, "commit", "-q", "--allow-empty", "-m", "base");
  git(repo, "push", "-q", "origin", "main");
  git(repo, "worktree", "add", "-q", worktree, "-b", BRANCH);
  git(worktree, "push", "-q", "origin", BRANCH);
});

afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

function addJob(job: Partial<NewJob> = {}, run: Partial<NewRun> = {}): Job {
  const inserted = insertJob(db, {
    id: "job-1",
    repoPath: repo,
    targetKind: "prompt",
    targetRef: "fix the bug",
    branchName: BRANCH,
    worktreePath: worktree,
    runner: "rex",
    state: "running",
    threadId: "block-1",
    ...job,
  });

  insertRun(db, {
    jobKey: inserted.key,
    kind: "feature",
    deliveredAt: new Date(Date.now() - 60_000),
    ...run,
  });

  return inserted;
}

let statusTime = Date.now();

// Every call reports a newer status, as agents do throughout a turn.
function thread(
  status: "running" | "done" | "idle",
  overrides: Partial<ThreadState> = {},
): ThreadState {
  statusTime += 1;

  return {
    threadId: "block-1",
    title: null,
    link: null,
    status,
    statusUpdatedAt: new Date(statusTime),
    activeRunId: null,
    latestRunId: null,
    pendingRequestCount: 0,
    pendingBackgroundTasks: 0,
    branch: null,
    worktreePath: null,
    linkedPullRequestUrl: null,
    error: null,
    ...overrides,
  };
}

function observation(overrides: Partial<PrObservation> = {}): PrObservation {
  return {
    state: "OPEN",
    headSha: "abc",
    checks: { state: null, checks: [] },
    unresolvedThreads: [],
    heldThreads: [],
    latestReviewId: null,
    threadComments: {},
    changesRequestedReviewId: null,
    ...overrides,
  };
}

const ask = (reason = REASON, path = worktree) => requestInput(ctx, { path, reason });
const see = (job: Job, state: ThreadState) => applyThread(ctx, job.key, state);
const ack = (job: Job, seen = observation()) => acknowledgeRequest(ctx, job, async () => seen);
const events = () => notified.map(({ event }) => event);

describe("finding the job", () => {
  it("resolves the worktree from a subdirectory and nothing outside it", async () => {
    const job = addJob();
    const nested = join(worktree, "packages", "core");

    mkdirSync(nested, { recursive: true });
    await expect(ask(REASON, repo)).rejects.toMatchObject({ status: 404 });
    await expect(ask(REASON, dir)).rejects.toMatchObject({ status: 400 });

    // A repo nested in the worktree isn't the job's worktree.
    git(nested, "init", "-q", "vendored");
    await expect(ask(REASON, join(nested, "vendored"))).rejects.toMatchObject({ status: 404 });
    expect(getJob(db, job.key)?.state).toBe("running");

    expect(await ask(REASON, nested)).toMatchObject({ id: "job-1", state: "needs_input" });
  });

  it("rejects finished and ambiguous jobs, but ignores a finished job with the same worktree", async () => {
    const old = addJob({ id: "old", state: "cancelled" });

    await expect(ask()).rejects.toMatchObject({ status: 409 });

    addJob();
    expect(await ask()).toMatchObject({ id: "job-1" });
    expect(getJob(db, old.key)?.state).toBe("cancelled");

    addJob({ id: "job-2" });
    await expect(ask()).rejects.toMatchObject({ status: 409 });
  });

  it("rejects another clone at a removed worktree's path", async () => {
    addJob();
    git(repo, "worktree", "remove", "--force", worktree);
    git(dir, "clone", "-q", repo, worktree);

    await expect(ask()).rejects.toMatchObject({ status: 409 });
  });
});

describe("waiting for a decision", () => {
  it("keeps the request through the rest of the turn, then resumes on the next one", async () => {
    const job = addJob();

    await ask();
    pr = OPEN_PR;

    const ended = thread("done");

    for (const state of [
      thread("running"),
      thread("done", { pendingBackgroundTasks: 1 }),
      thread("running"),
      ended,
      ended,
    ]) {
      await see(job, state);
      expect(getJob(db, job.key)).toMatchObject({
        state: "needs_input",
        inputRequest: { reason: REASON },
      });
    }

    expect(getJob(db, job.key)).toMatchObject({ prUrl: PR_URL, prTitle: "Add OAuth" });
    expect(events()).toEqual(["needs_input"]);

    await see(job, thread("running"));
    expect(getJob(db, job.key)).toMatchObject({ state: "running", inputRequest: null });

    await see(job, thread("done"));
    expect(getJob(db, job.key)).toMatchObject({ state: "done", prUrl: PR_URL });
    expect(events()).toEqual(["needs_input"]);
  });

  it("resumes a question asked before there was a PR", async () => {
    const job = addJob();

    await ask();
    await see(job, thread("done"));
    await see(job, thread("running"));
    pr = OPEN_PR;
    await see(job, thread("done"));

    expect(getJob(db, job.key)).toMatchObject({ state: "done", prUrl: PR_URL });
    expect(events()).toEqual(["needs_input", "pr_opened"]);
  });

  it("counts a reply whose turn ended before anything saw it start", async () => {
    const job = addJob();

    pr = OPEN_PR;
    await ask();
    await see(job, thread("done"));
    await see(job, thread("done"));

    expect(getJob(db, job.key)).toMatchObject({ state: "done", inputRequest: null });
    expect(events()).toEqual(["needs_input"]);
  });

  it("wins over a PR lookup that was already finishing the run", async () => {
    const job = addJob();
    const found = Promise.withResolvers<DiscoveredPr>();
    const slow = { ...ctx, github: { ...ctx.github, findPr: () => found.promise } };
    const finishing = applyThread(slow, job.key, thread("done"));

    await ask();
    found.resolve(OPEN_PR);
    await finishing;

    expect(getJob(db, job.key)).toMatchObject({ state: "needs_input", prUrl: PR_URL });
    expect(events()).toEqual(["needs_input"]);
  });

  it("outlives the agent, and reopening its tab isn't an answer", async () => {
    const job = addJob();

    await ask();
    pr = OPEN_PR;
    await applyGoneSession(ctx, job.key, "block-1");
    expect(getJob(db, job.key)).toMatchObject({ state: "needs_input", prUrl: PR_URL });

    // The reopened agent reports its first status after the old one exited.
    statusTime = Date.now() + 1_000;
    updateJob(db, job.key, { threadId: "block-2" });

    for (const state of [
      thread("running", { threadId: "block-2", signingIn: true }),
      thread("running", { threadId: "block-2", pendingRequestCount: 1 }),
      thread("idle", { threadId: "block-2", statusUpdatedAt: new Date(Date.now() - 20_000) }),
      thread("error" as "idle", { threadId: "block-2" }),
    ]) {
      await see(job, state);
      expect(getJob(db, job.key)?.state).toBe("needs_input");
    }

    await see(job, thread("running", { threadId: "block-2" }));
    expect(getJob(db, job.key)?.state).toBe("running");
  });

  it("settles a request whose session is replaced before its exit is noticed", async () => {
    const job = addJob();

    await ask();
    ctx.runners.rex!.open = async () => ({ threadId: "block-2" });
    await openJob(ctx, job, DEFAULT_CONFIG);
    await see(job, thread("idle", { threadId: "block-2" }));
    expect(getJob(db, job.key)?.state).toBe("needs_input");

    await see(job, thread("running", { threadId: "block-2" }));
    expect(getJob(db, job.key)?.state).toBe("running");
  });

  it("isn't cleared by the PR becoming mergeable or by an unrelated reason, but ends on merge", async () => {
    const job = addJob(
      { state: "done", prUrl: PR_URL, prBaseBranch: "main" },
      { endedAt: new Date() },
    );

    await ask("the PR conflicts with main");
    applyMergeable(ctx, job.key, true);
    needsInput(ctx, job.key, "follow-ups ran out");
    expect(getJob(db, job.key)).toMatchObject({
      state: "needs_input",
      inputRequest: { reason: "the PR conflicts with main" },
    });

    session = thread("running");
    applyPrEvents(ctx, job.key, ["merged"], observation({ state: "MERGED" }));
    expect(getJob(db, job.key)).toMatchObject({ state: "merged", inputRequest: null });
  });

  it("notifies once per question", async () => {
    addJob();
    await ask();
    await ask();
    await ask("And the old table?");

    expect(notified.map(({ reason }) => reason)).toEqual([REASON, "And the old table?"]);
  });

  it("keeps the gate of a follow-up closed after the user replies", async () => {
    const startSha = git(worktree, "rev-parse", "HEAD");
    const job = addJob(
      { state: "awaiting_push", prUrl: PR_URL },
      { kind: "followup", gate: "closed", startSha },
    );

    git(worktree, "commit", "-q", "--allow-empty", "-m", "fix");
    await ask();
    await see(job, thread("done"));
    await see(job, thread("running"));
    await see(job, thread("done"));

    expect(getJob(db, job.key)?.state).toBe("awaiting_push");
  });
});

describe("acknowledging", () => {
  it("completes a clean, pushed job with an open PR", async () => {
    const job = addJob();

    pr = OPEN_PR;
    await ask();

    await expect(requeueJob(ctx, job)).rejects.toMatchObject({ status: 409 });
    expect(await ack(job)).toBe("done");
    expect(getJob(db, job.key)).toMatchObject({ inputRequest: null, prUrl: PR_URL });
    expect(latestRun(db, job.key)?.result).toEqual({ status: "done" });
    expect(events()).toEqual(["needs_input"]);
    await expect(ack(job)).rejects.toMatchObject({ status: 409 });
  });

  it("refuses while anything is unfinished", async () => {
    const job = addJob();

    await ask();
    await expect(ack(job)).rejects.toThrow("no open PR");

    pr = OPEN_PR;
    session = thread("running");
    await expect(ack(job)).rejects.toThrow("still running a turn");

    session = thread("done");
    await expect(ack(job, observation({ state: "CLOSED" }))).rejects.toThrow("confirmed as open");

    writeFileSync(join(worktree, "draft.txt"), "");
    await expect(ack(job)).rejects.toThrow("uncommitted or unpushed");

    git(worktree, "add", ".");
    git(worktree, "commit", "-q", "-m", "draft");
    await expect(ack(job)).rejects.toThrow("uncommitted or unpushed");
    expect(getJob(db, job.key)?.inputRequest?.reason).toBe(REASON);

    git(worktree, "push", "-q", "origin", BRANCH);
    expect(await ack(job)).toBe("done");
  });

  it("refuses a follow-up that hasn't fixed what triggered it", async () => {
    const startSha = git(worktree, "rev-parse", "HEAD");
    const trigger = { reviewId: "r1", threads: ["t1"], checks: [], headSha: startSha };
    const job = addJob({ prUrl: PR_URL }, { kind: "followup", gate: "closed", startSha, trigger });

    await ask();
    await expect(ack(job, observation({ unresolvedThreads: ["t1"] }))).rejects.toThrow(
      "hasn't pushed a fix",
    );
    expect(await ack(job)).toBe("done");
  });
});
