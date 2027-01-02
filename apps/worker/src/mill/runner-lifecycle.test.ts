import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  DEFAULT_CONFIG,
  resolvePaths,
  worktreePath,
  type AddRequest,
  type Config,
} from "@openmill/core";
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
import type { Runner, SessionLookup, SessionState, StartSessionInput } from "../runner/types.ts";
import { validateRexSettings } from "../runner/rex/agents.ts";
import { SessionWatcher } from "../runner/session-watcher.ts";
import { createPendingActionHandler } from "../worker/pending-actions.ts";
import { cancelJobById, handoffJobById, requeueJobById, showJobById } from "./actions.ts";
import { addBatch, addJob } from "./add.ts";
import type { MillDeps } from "./context.ts";
import { Mill } from "./index.ts";
import { SESSION_OPEN_REASON, removeWorktreeIfSafe } from "./lifecycle.ts";
import { applyPrEvents } from "./pr-events.ts";
import { savePrTitle } from "./pr-title.ts";
import { launch } from "./session.ts";
import { TEST_WORKER_ID, makeMillDeps, makeRunner } from "./test-helpers.ts";
import { applyGoneSession, applySession } from "./session-state.ts";

const PR_URL = "https://github.com/org/repo/pull/42";
const BRANCH = "openmill/job-1";

let db: Db;
let dir: string;
let repo: string;
let worktree: string;

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
}

beforeEach(() => {
  db = openDb(":memory:");
  dir = realpathSync(mkdtempSync(join(tmpdir(), "openmill-lifecycle-")));
  repo = join(dir, "repo");
  worktree = join(dir, "worktree");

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

const CONFIG: Config = { ...DEFAULT_CONFIG, runners: { rex: { agent: "claude" } } };

function makeDeps(runners: MillDeps["runners"], { pr }: { pr?: DiscoveredPr } = {}): MillDeps {
  return makeMillDeps({
    db,
    paths: resolvePaths(dir),
    runners,
    github: { findPr: async () => pr },
  });
}

function addStarted(job: Partial<NewJob> = {}, run: Partial<NewRun> = {}): Job {
  const inserted = insertJob(db, {
    id: "job-1",
    repoId: repo,
    repoPath: repo,
    targetKind: "prompt",
    targetRef: "fix the bug",
    branchName: BRANCH,
    worktreePath: worktree,
    runner: "rex",
    workerId: TEST_WORKER_ID,
    state: "running",
    threadId: "block-1",
    // These worktrees are made before the job, which openmill never does.
    createdAt: new Date(0),
    ...job,
  });

  insertRun(db, { jobKey: inserted.key, kind: "feature", deliveredAt: new Date(), ...run });

  return inserted;
}

function makeSession(overrides: Partial<SessionState> = {}): SessionState {
  return {
    threadId: "block-1",
    status: "done",
    statusUpdatedAt: new Date(),
    pendingRequestCount: 0,
    pendingBackgroundTasks: 0,
    error: null,
    ...overrides,
  };
}

function forced(id = "job-1"): AddRequest {
  return {
    repo,
    id,
    target: { kind: "prompt", text: "try again" },
    idSource: "explicit",
    dependsOn: [],
    interactive: false,
    force: true,
  };
}

const followup = { state: "running", prUrl: PR_URL } as const;

function secondsAgo(seconds: number): Date {
  return new Date(Date.now() - seconds * 1_000);
}

describe("timed statuses", () => {
  it("finishes a follow-up on its own done, not the previous turn's", async () => {
    const deliveredAt = new Date(Date.now() - 10_000);
    const doneAt = new Date(Date.now() - 1_000);
    const job = addStarted(followup, { kind: "followup", deliveredAt, startSha: "old" });
    const ctx = makeDeps({});

    await applySession(
      ctx,
      job.key,
      makeSession({ statusUpdatedAt: new Date(deliveredAt.getTime() - 1) }),
    );
    expect(getJob(db, job.key)?.state).toBe("running");

    await applySession(ctx, job.key, makeSession({ statusUpdatedAt: doneAt }));
    expect(getJob(db, job.key)?.state).toBe("done");
    expect(latestRun(db, job.key)?.statusAt).toEqual(doneAt);
  });

  it("asks for input when blocked, then picks up a finished turn it never saw working", async () => {
    const deliveredAt = new Date(Date.now() - 60_000);
    const blockedAt = new Date(Date.now() - 50_000);
    const answered = new Date(Date.now() - 20_000);
    const job = addStarted({}, { deliveredAt });

    await applySession(
      makeDeps({}),
      job.key,
      makeSession({
        status: "running",
        statusUpdatedAt: blockedAt,
        pendingRequestCount: 1,
        pendingRequestReason: "Which database?",
      }),
    );
    expect(getJob(db, job.key)?.state).toBe("needs_input");
    expect(latestRun(db, job.key)).toMatchObject({
      statusAt: blockedAt,
      result: { status: "needs_input", reason: "Which database?" },
    });

    await applySession(
      makeDeps({}, { pr: { url: PR_URL, title: "Add OAuth", state: "OPEN" } }),
      job.key,
      makeSession({ statusUpdatedAt: answered }),
    );
    expect(getJob(db, job.key)).toMatchObject({ state: "done", prUrl: PR_URL });
    expect(latestRun(db, job.key)?.statusAt).toEqual(answered);
  });

  it("tracks a turn the user starts while the job is awaiting_push", async () => {
    const startSha = git(worktree, "rev-parse", "HEAD");
    const settledAt = secondsAgo(60);
    const job = addStarted(
      { state: "awaiting_push", prUrl: PR_URL },
      {
        kind: "followup",
        gate: "closed",
        startSha,
        deliveredAt: secondsAgo(90),
        statusAt: settledAt,
      },
    );
    const ctx = makeDeps({});
    const apply = async (status: SessionState["status"], statusUpdatedAt: Date) => {
      await applySession(ctx, job.key, makeSession({ status, statusUpdatedAt }));

      return getJob(db, job.key)?.state;
    };

    git(worktree, "commit", "-q", "--allow-empty", "-m", "fix");

    expect(await apply("done", settledAt)).toBe("awaiting_push");
    expect(await apply("running", secondsAgo(40))).toBe("running");
    expect(await apply("idle", secondsAgo(5))).toBe("running");
    expect(await apply("done", secondsAgo(4))).toBe("awaiting_push");
    expect(latestRun(db, job.key)).toMatchObject({ gate: "closed", endedAt: null });

    git(worktree, "push", "-q", "origin", BRANCH);
    expect(await apply("done", secondsAgo(2))).toBe("done");
  });

  it("completes an awaiting_push job pushed from another clone once GitHub reports it", async () => {
    const startSha = git(worktree, "rev-parse", "HEAD");
    const job = addStarted(
      { state: "awaiting_push", prUrl: PR_URL },
      { kind: "followup", gate: "closed", startSha, statusAt: new Date() },
    );
    const session = makeSession({ statusUpdatedAt: secondsAgo(60) });
    const fetched = Promise.withResolvers<void>();
    const ctx = makeMillDeps({ db, onSchedule: fetched.resolve });
    const watcher = new SessionWatcher({
      jobs: () => ctx.state.ownedJobs(),
      runners: { rex: makeRunner({ show: async () => session }) },
      onSession: async ({ key }, seen) => applySession(ctx, key, seen as SessionState),
      recheckAt: () => undefined,
      log: () => {},
    });

    git(worktree, "commit", "-q", "--allow-empty", "-m", "fix");
    git(dir, "clone", "-q", "origin.git", "clone");
    git(join(dir, "clone"), "fetch", "-q", worktree, BRANCH);
    git(join(dir, "clone"), "push", "-q", "origin", `FETCH_HEAD:refs/heads/${BRANCH}`);

    await watcher.poll();
    expect(getJob(db, job.key)?.state).toBe("awaiting_push");

    await applyPrEvents(ctx, job.key, ["head_moved"], {
      state: "OPEN",
      headSha: git(worktree, "rev-parse", "HEAD"),
      checks: { state: null, checks: [] },
      unresolvedThreads: [],
      heldThreads: [],
      latestReviewId: null,
      threadComments: {},
      changesRequestedReviewId: null,
    });
    await fetched.promise;
    await watcher.poll();
    await watcher.close();

    expect(getJob(db, job.key)?.state).toBe("done");
    expect(latestRun(db, job.key)?.result).toEqual({ status: "done" });
  });

  it("asks for input when the agent never starts", async () => {
    const job = addStarted({}, { deliveredAt: new Date(Date.now() - 121_000) });

    await applySession(
      makeDeps({}),
      job.key,
      makeSession({ status: "idle", statusUpdatedAt: null }),
    );

    expect(getJob(db, job.key)?.state).toBe("needs_input");
    expect(latestRun(db, job.key)?.result?.reason).toMatch(/never started/);
  });

  it("looks again at an unchanged idle session once 15 seconds have passed", async () => {
    addStarted({ state: "failed" });

    const ctx = makeDeps({});
    const updatedAt = Date.now();
    const seen: SessionLookup[] = [];
    const runner = makeRunner({
      show: async () => makeSession({ status: "idle", statusUpdatedAt: new Date(updatedAt) }),
    });
    const watcher = new SessionWatcher({
      jobs: () => ctx.state.ownedJobs(),
      runners: { rex: runner },
      onSession: async (_job, session) => {
        seen.push(session);
      },
      recheckAt: () => undefined,
      log: () => {},
    });
    const now = Date.now;

    try {
      await watcher.poll();
      await watcher.poll();
      expect(seen).toHaveLength(1);

      Date.now = () => updatedAt + 15_000;
      await watcher.poll();
      await watcher.poll();
      expect(seen).toHaveLength(2);
    } finally {
      Date.now = now;
      await watcher.close();
    }
  });
});

function applyGone(job: Job, pr?: DiscoveredPr): Promise<void> {
  return applyGoneSession(makeDeps({}, { pr }), job.key, "block-1");
}

describe("gone sessions", () => {
  it("adopts the PR of a running job, or fails it", async () => {
    const withPr = addStarted();
    const without = addStarted({ id: "job-2", interactive: true });

    await applyGone(withPr, { url: PR_URL, title: "Add OAuth", state: "OPEN" });
    await applyGone(without);

    expect(getJob(db, withPr.key)).toMatchObject({ state: "done", prUrl: PR_URL });
    expect(getJob(db, without.key)?.state).toBe("failed");
    expect(latestRun(db, without.key)?.result).toEqual({
      status: "failed",
      reason: "the agent exited",
    });
  });

  it("checks a running follow-up's branch before failing it", async () => {
    const startSha = git(worktree, "rev-parse", "HEAD");
    const job = addStarted(followup, { kind: "followup", gate: "closed", startSha });

    git(worktree, "commit", "-q", "--allow-empty", "-m", "fix");
    await applyGone(job);
    expect(getJob(db, job.key)?.state).toBe("awaiting_push");

    await applyGone(job);
    expect(getJob(db, job.key)?.state).toBe("awaiting_push");

    git(worktree, "push", "-q", "origin", BRANCH);
    await applyGone(job);
    expect(getJob(db, job.key)?.state).toBe("done");
  });

  it("fails a follow-up that left uncommitted changes", async () => {
    const job = addStarted(followup, { kind: "followup" });

    writeFileSync(join(worktree, "file.txt"), "unfinished\n");
    await applyGone(job);

    expect(getJob(db, job.key)?.state).toBe("failed");
  });

  it("returns a job to done when the user's session closes", async () => {
    const job = addStarted({
      state: "needs_input",
      prUrl: PR_URL,
      blockedReason: SESSION_OPEN_REASON,
    });

    await applyGone(job);

    expect(getJob(db, job.key)).toMatchObject({ state: "done", blockedReason: null });
  });

  it.each(["needs_input", "failed"])("keeps a %s job until its PR appears", async (state) => {
    const job = addStarted({ state });

    await applyGone(job);
    expect(getJob(db, job.key)?.state).toBe(state);

    await applyGone(job, { url: PR_URL, title: "Add OAuth", state: "OPEN" });
    expect(getJob(db, job.key)?.state).toBe("done");
  });

  it("ignores the old session while a launch is replacing it", async () => {
    const job = addStarted();
    const ctx = makeDeps({});

    void ctx.launches.track(job.key, () => new Promise(() => {}));
    await applyGoneSession(ctx, job.key, "block-1");

    expect(getJob(db, job.key)?.state).toBe("running");
  });
});

async function showWorking(): Promise<SessionState> {
  return makeSession({ status: "running" });
}

function cancel(id: string, runner: Runner) {
  const job = addStarted({ id });
  const ctx = makeDeps({ rex: runner });
  const pendingActions = createPendingActionHandler(ctx, { forget: () => {} });

  return cancelJobById(ctx, pendingActions, job.id, job.repoId);
}

describe("cancel", () => {
  it("interrupts the turn, and still cancels when the session is gone or can't be reached", async () => {
    const interrupted: string[] = [];
    const interrupt = async ({ threadId }: { threadId: string }) => {
      interrupted.push(threadId);
    };

    expect(await cancel("a", makeRunner({ show: showWorking, interrupt }))).toMatchObject({
      interrupted: true,
      stillRunning: false,
    });
    expect(await cancel("b", makeRunner({ show: async () => "gone", interrupt }))).toMatchObject({
      state: "cancelled",
      interrupted: false,
      stillRunning: false,
    });
    expect(
      await cancel(
        "c",
        makeRunner({
          show: showWorking,
          interrupt: async () => {
            throw new Error("not found");
          },
        }),
      ),
    ).toMatchObject({ state: "cancelled", interrupted: false, stillRunning: true });
    expect(interrupted).toEqual(["block-1"]);
  });
});

describe("add --force", () => {
  it("closes the old session, and nothing at all when the add is rejected", async () => {
    const job = addStarted();
    const closed: string[] = [];
    const ctx = makeDeps({
      rex: makeRunner({
        close: async (threadId) => {
          expect(getJob(db, job.key)?.state).toBe("running");
          closed.push(threadId);
        },
      }),
    });

    await expect(
      addBatch(ctx, { jobs: [forced(), { ...forced("job-2"), dependsOn: ["missing"] }] }, CONFIG),
    ).rejects.toThrow(/unknown job missing/);
    expect(closed).toEqual([]);

    await addJob(ctx, forced(), CONFIG);
    expect(closed).toEqual(["block-1"]);
    expect(getJob(db, job.key)).toMatchObject({
      state: "queued",
      threadId: null,
      worktreePath: worktree,
    });
  });

  it("doesn't re-queue when closing fails or the job is still starting", async () => {
    const job = addStarted();
    const ctx = makeDeps({
      rex: makeRunner({
        close: async () => {
          throw new Error("no server");
        },
      }),
    });

    await expect(addJob(ctx, forced(), CONFIG)).rejects.toMatchObject({ status: 409 });

    void ctx.launches.track(job.key, () => new Promise(() => {}));
    await expect(addJob(ctx, forced(), CONFIG)).rejects.toThrow(/still starting/);
    expect(getJob(db, job.key)).toMatchObject({ state: "running", threadId: "block-1" });
  });

  it("moves a T3 Code job to Rex once its branch is safe to free", async () => {
    const job = addStarted({ runner: "t3", state: "failed" });
    const ctx = makeDeps({ rex: makeRunner() });

    writeFileSync(join(worktree, "file.txt"), "unsaved\n");
    await expect(addJob(ctx, forced(), CONFIG)).rejects.toThrow(worktree);
    expect(getJob(db, job.key)).toMatchObject({ runner: "t3", state: "failed" });
    expect(existsSync(worktree)).toBe(true);

    rmSync(join(worktree, "file.txt"));
    await addJob(ctx, forced(), CONFIG);
    expect(getJob(db, job.key)).toMatchObject({
      runner: "rex",
      state: "queued",
      worktreePath: worktreePath(ctx.paths, repo, "job-1"),
    });
    expect(existsSync(worktree)).toBe(false);
  });

  it("names the checkout that holds the branch when it isn't the job's worktree", async () => {
    const elsewhere = join(dir, "elsewhere", "checkout");

    mkdirSync(dirname(elsewhere));
    git(repo, "worktree", "move", worktree, elsewhere);
    addStarted({ runner: "t3", state: "failed" });

    const ctx = makeDeps({ rex: makeRunner() });

    await expect(addJob(ctx, forced(), CONFIG)).rejects.toThrow(elsewhere);
    expect(existsSync(elsewhere)).toBe(true);
  });
});

function makeSwitching(overrides: Partial<Runner> = {}) {
  const closed: string[] = [];
  const started: StartSessionInput[] = [];
  const ctx = makeDeps({
    rex: makeRunner({
      validateSettings: validateRexSettings,
      close: async (threadId) => void closed.push(threadId),
      findTranscript: async ({ agentSessionId }) => `/transcripts/${agentSessionId}.jsonl`,
      start: async (input) => {
        started.push(input);

        return { threadId: "block-2" };
      },
      ...overrides,
    }),
  });

  return { ctx, closed, started };
}

describe("handoff", () => {
  const claude = { agent: "claude", model: "opus", effort: "high" };
  const trigger = { reviewId: null, threads: [], checks: ["lint"], headSha: "abc" };

  it("takes over the old runner's transcript and dirty checkout even for the same agent", async () => {
    const job = addStarted(
      {
        ...claude,
        runner: "t3",
        state: "failed",
        threadLink: "old-link",
        agentSessionId: "old",
        baseBranch: "origin/main",
        prBaseBranch: "main",
      },
      { ...claude, endedAt: new Date() },
    );

    writeFileSync(join(worktree, "unfinished"), "keep");
    const { ctx, started } = makeSwitching();
    const closed: string[] = [];

    ctx.runners.t3 = makeRunner({
      ready: async () => ({ ok: false, reason: "old runner unavailable for new work" }),
      findTranscript: async () => "/old/transcript",
      close: async (id) => void closed.push(id),
    });

    await handoffJobById(ctx, job.id, { runner: "rex" }, job.repoId, {
      ...CONFIG,
      runners: { rex: { agent: "claude", model: "global", effort: "low" } },
      repos: { [repo]: { runners: { rex: { model: "local" } } } },
    });
    expect(closed).toEqual(["block-1"]);
    expect(getJob(db, job.key)).toMatchObject({
      runner: "rex",
      threadId: null,
      threadLink: null,
      agentSessionId: null,
      agent: "claude",
      model: "local",
      effort: "low",
      takeover: { transcript: "/old/transcript" },
    });
    launch(ctx, job.key, CONFIG);
    await ctx.launches.drain();
    expect(started[0]?.message).toContain("/old/transcript");
    expect(existsSync(join(worktree, "unfinished"))).toBe(true);
  });

  it("keeps the original worktree when a managed runner cannot take it over in place", async () => {
    const job = addStarted(
      {
        runner: "t3",
        state: "queued",
        threadId: null,
        baseBranch: "main",
        prBaseBranch: "main",
        takeover: { transcript: "/old/transcript", reason: null },
      },
      { endedAt: new Date() },
    );
    const closed: string[] = [];
    const ctx = makeDeps({
      t3: makeRunner({
        start: async () => ({ threadId: "other", worktreePath: join(dir, "other") }),
        close: async (id) => void closed.push(id),
      }),
    });

    launch(ctx, job.key, CONFIG);
    await ctx.launches.drain();
    expect(closed).toEqual(["other"]);
    expect(getJob(db, job.key)).toMatchObject({
      state: "failed",
      worktreePath: worktree,
      threadId: null,
    });
  });

  it("records a managed checkout for pruning when cancelled during start", async () => {
    const job = addStarted(
      {
        runner: "t3",
        state: "queued",
        threadId: null,
        baseBranch: "main",
        prBaseBranch: "main",
        worktreePath: join(dir, "placeholder"),
      },
      { endedAt: new Date() },
    );
    const closed: string[] = [];
    const ctx = makeDeps({
      t3: makeRunner({
        start: async () => {
          await ctx.state.client().jobs.cancel(job.id, job.repoId);
          await ctx.state.refresh();

          return { threadId: "cancelled", worktreePath: worktree };
        },
        close: async (id) => void closed.push(id),
      }),
    });

    launch(ctx, job.key, CONFIG);
    await ctx.launches.drain();
    expect(closed).toEqual(["cancelled"]);
    expect(getJob(db, job.key)).toMatchObject({
      state: "cancelled",
      worktreePath: worktree,
      threadId: null,
      pendingAction: null,
    });
  });

  it("saves a runner-managed checkout, link and turn without creating a local checkout", async () => {
    const unused = join(dir, "unused");
    const job = addStarted(
      {
        runner: "t3",
        state: "queued",
        threadId: null,
        worktreePath: unused,
        baseBranch: "origin/main",
        prBaseBranch: "main",
      },
      { endedAt: new Date() },
    );
    const ctx = makeDeps({
      t3: makeRunner({
        start: async () => ({
          threadId: "thread",
          worktreePath: worktree,
          threadLink: "link",
          turnId: "turn",
        }),
        send: async () => ({ turnId: "next", threadLink: null }),
      }),
    });

    launch(ctx, job.key, CONFIG);
    await ctx.launches.drain();
    expect(existsSync(unused)).toBe(false);
    expect(getJob(db, job.key)).toMatchObject({
      threadId: "thread",
      threadLink: "link",
      worktreePath: worktree,
    });
    expect(latestRun(db, job.key)?.runnerRunId).toBe("turn");

    await ctx.state.patchRun(latestRun(db, job.key)!.id, { endedAt: Date.now() });
    await ctx.state.patchJob(job.key, { state: "failed" });
    await ctx.state.patchJob(job.key, { state: "queued" });
    launch(ctx, job.key, CONFIG);
    await ctx.launches.drain();
    expect(getJob(db, job.key)).toMatchObject({
      threadId: "thread",
      threadLink: null,
      worktreePath: worktree,
    });
    expect(latestRun(db, job.key)?.runnerRunId).toBe("next");
  });

  it("starts another agent on a failed follow-up, and remembers the takeover if its launch fails", async () => {
    const job = addStarted(
      {
        ...claude,
        state: "failed",
        prUrl: PR_URL,
        agentSessionId: "claude-1",
        baseBranch: "origin/main",
        prBaseBranch: "main",
      },
      {
        ...claude,
        kind: "followup",
        trigger,
        gate: "closed",
        startSha: "abc",
        endedAt: new Date(),
      },
    );
    const failing = makeSwitching({
      start: async () => {
        throw new Error("the session is full");
      },
    });

    await handoffJobById(failing.ctx, job.id, { agent: "codex", effort: "low" }, job.repoId);
    expect(failing.closed).toEqual(["block-1"]);
    expect(getJob(db, job.key)).toMatchObject({
      state: "queued",
      agent: "codex",
      model: null,
      effort: "low",
      threadId: null,
      agentSessionId: null,
      prUrl: PR_URL,
      baseBranch: "origin/main",
      worktreePath: worktree,
    });
    expect(await showJobById(failing.ctx, job.id, job.repoId)).toMatchObject({
      agent: "codex",
      model: null,
      effort: "low",
    });

    launch(failing.ctx, job.key, CONFIG);
    await failing.ctx.launches.drain();
    expect(getJob(db, job.key)).toMatchObject({
      state: "failed",
      takeover: { transcript: "/transcripts/claude-1.jsonl" },
    });

    const { ctx, started } = makeSwitching();

    await requeueJobById(ctx, job.id, job.repoId, CONFIG);
    launch(ctx, job.key, CONFIG);
    await ctx.launches.drain();

    expect(started).toMatchObject([{ agent: "codex", effort: "low", takeover: true }]);
    expect(started[0]?.model).toBeUndefined();
    expect(started[0]?.message).toMatch(
      /^Another agent already started[^]*claude-1\.jsonl[^]*Failing checks to fix: lint/,
    );
    expect(getJob(db, job.key)).toMatchObject({ threadId: "block-2" });
    expect(latestRun(db, job.key)).toMatchObject({
      kind: "followup",
      gate: "closed",
      agent: "codex",
    });
  });

  it("starts over with the same note when the new agent's tab opened but the agent never ran", async () => {
    const job = addStarted(
      { ...claude, state: "failed", baseBranch: "origin/main", prBaseBranch: "main" },
      { endedAt: new Date() },
    );
    // Sending would resume whatever conversation the agent had here before the switch.
    const { ctx, closed, started } = makeSwitching();

    await handoffJobById(ctx, job.id, { agent: "codex" }, job.repoId);
    launch(ctx, job.key, CONFIG);
    await ctx.launches.drain();
    await applyGoneSession(ctx, job.key, "block-2");
    expect(getJob(db, job.key)).toMatchObject({ state: "failed", threadId: "block-2" });

    await requeueJobById(ctx, job.id, job.repoId, CONFIG);
    launch(ctx, job.key, CONFIG);
    await ctx.launches.drain();
    expect(closed).toEqual(["block-1", "block-2"]);

    const note = expect.stringMatching(/^Another agent already started/);

    expect(started).toMatchObject([{ message: note }, { message: note }]);

    // Antigravity reports idle for the first seconds of a sign-in prompt.
    await applySession(ctx, job.key, makeSession({ threadId: "block-2", status: "idle" }));
    expect(getJob(db, job.key)?.takeover).not.toBeNull();

    await applySession(ctx, job.key, makeSession({ threadId: "block-2", status: "running" }));
    expect(getJob(db, job.key)).toMatchObject({ state: "running", takeover: null });
  });

  it("ends the open run of a needs_input job, even without a PR", async () => {
    const job = addStarted({
      ...claude,
      state: "needs_input",
      blockedReason: "Which?",
      pendingInputReason: "Which?",
    });
    const { ctx } = makeSwitching();

    expect(await handoffJobById(ctx, job.id, { agent: "codex" }, job.repoId)).toEqual({
      state: "queued",
      transcriptMissing: false,
    });
    expect(getJob(db, job.key)).toMatchObject({ pendingInputReason: null });
    expect(latestRun(db, job.key)?.result).toEqual({
      status: "cancelled",
      reason: "codex took over",
    });
  });

  it("continues a turn the user started, not the finished restack before it", async () => {
    const ended = new Date(Date.now() - 60_000);
    const job = addStarted(
      {
        ...claude,
        prUrl: PR_URL,
        agentSessionId: "claude-1",
        baseBranch: "origin/main",
        prBaseBranch: "main",
      },
      {
        kind: "restack",
        restack: { base: "merged-parent", cut: "abc" },
        startSha: "abc",
        statusAt: ended,
        endedAt: ended,
        result: { status: "done" },
      },
    );
    const { ctx, started } = makeSwitching();

    await applySession(ctx, job.key, makeSession({ status: "error", error: "usage limit" }));
    expect(getJob(db, job.key)?.state).toBe("failed");

    await handoffJobById(ctx, job.id, { agent: "codex" }, job.repoId);
    launch(ctx, job.key, CONFIG);
    await ctx.launches.drain();
    expect(started[0]?.message).toMatch(/reason: usage limit[^]*what was in progress/);
    expect(started[0]?.message).not.toContain("merged-parent");

    git(worktree, "push", "origin", BRANCH);
    await applySession(ctx, job.key, makeSession({ threadId: "block-2", status: "done" }));
    expect(getJob(db, job.key)).toMatchObject({ state: "done", prBaseBranch: "main" });
  });

  it("needs the transcript again to hand on a continued turn that hasn't finished", async () => {
    const job = addStarted(
      { ...claude, state: "needs_input", prUrl: PR_URL },
      { kind: "followup", trigger: null, gate: "closed" },
    );
    const { ctx, closed } = makeSwitching({ findTranscript: async () => undefined });

    await expect(handoffJobById(ctx, job.id, { agent: "codex" }, job.repoId)).rejects.toThrow(
      /transcript/,
    );
    expect(closed).toEqual([]);
  });

  it("keeps the first agent's transcript when the next agent never ran", async () => {
    const takeover = { transcript: "/transcripts/claude-1.jsonl", reason: "usage limit" };
    const job = addStarted(
      { agent: "codex", state: "failed", agentSessionId: "codex-1", takeover },
      { endedAt: new Date() },
    );

    await handoffJobById(makeSwitching().ctx, job.id, { agent: "pi" }, job.repoId);
    expect(getJob(db, job.key)).toMatchObject({ agent: "pi", agentSessionId: null, takeover });
  });

  it("starts a closed needs_input takeover over instead of reopening it", async () => {
    const takeover = { transcript: null, reason: null };
    const job = addStarted({ ...claude, state: "needs_input", takeover });
    // Reopening would bring back a session that never got the prompt.
    const { ctx } = makeSwitching({ show: async () => "gone" });

    expect(await requeueJobById(ctx, job.id, job.repoId, CONFIG)).toEqual({ state: "queued" });
    expect(getJob(db, job.key)).toMatchObject({ ...claude, takeover });
  });

  it("keeps the conversation when only the model changes", async () => {
    const job = addStarted(
      { ...claude, state: "failed", agentSessionId: "claude-1" },
      { endedAt: new Date() },
    );
    const { ctx, closed } = makeSwitching();

    await handoffJobById(ctx, job.id, { agent: "claude", model: "sonnet" }, job.repoId);
    expect(closed).toEqual(["block-1"]);
    expect(getJob(db, job.key)).toMatchObject({
      ...claude,
      model: "sonnet",
      threadId: "block-1",
      agentSessionId: "claude-1",
      takeover: null,
    });
  });

  it("changes nothing when the switch isn't possible", async () => {
    const { ctx, closed } = makeSwitching();
    const unready = makeSwitching({
      ready: async () => ({ ok: false, reason: "codex is too old" }),
    });
    const untraced = makeSwitching({
      findTranscript: async () => {
        throw new Error("unreadable");
      },
    });
    const failed = addStarted({ ...claude, state: "failed" }, { endedAt: new Date() });
    const finished = addStarted(
      { ...claude, id: "job-2", state: "needs_input", prUrl: PR_URL, blockedReason: "stuck" },
      { endedAt: new Date() },
    );
    const done = addStarted({ ...claude, id: "job-3", state: "done", prUrl: PR_URL });
    const old = addStarted({ id: "job-4", state: "failed", runner: "t3" }, { endedAt: new Date() });

    await expect(
      handoffJobById(ctx, failed.id, { agent: "claude" }, failed.repoId),
    ).rejects.toThrow(/already uses/);
    await expect(
      handoffJobById(unready.ctx, failed.id, { agent: "codex" }, failed.repoId),
    ).rejects.toThrow(/too old/);
    await expect(
      handoffJobById(untraced.ctx, finished.id, { agent: "codex" }, finished.repoId),
    ).rejects.toThrow(/transcript .* can't be found/);
    await expect(handoffJobById(ctx, done.id, { agent: "codex" }, done.repoId)).rejects.toThrow(
      /job-3 is done/,
    );
    await expect(handoffJobById(ctx, old.id, { agent: "codex" }, old.repoId)).rejects.toThrow(
      /T3 Code/,
    );

    expect([...closed, ...unready.closed, ...untraced.closed]).toEqual([]);

    for (const job of [failed, finished, done, old]) {
      expect(getJob(db, job.key)).toEqual(job);
    }
  });

  it("refuses to close the old session if the job resumed during preflight or is busy", async () => {
    const resumed = addStarted(
      { ...claude, id: "job-resumed", state: "needs_input" },
      { ...claude, endedAt: new Date() },
    );
    const switching = makeSwitching({
      ready: async () => {
        updateJob(db, resumed.key, { state: "running" });

        return { ok: true };
      },
    });

    await expect(
      handoffJobById(switching.ctx, resumed.id, { agent: "codex" }, resumed.repoId),
    ).rejects.toThrow(/changed while it was being handed off/);
    expect(switching.closed).toEqual([]);
    expect(getJob(db, resumed.key)?.state).toBe("running");

    const busyJob = addStarted(
      { ...claude, id: "job-busy", state: "needs_input" },
      { ...claude, endedAt: new Date() },
    );
    const busyRunner = makeSwitching({
      show: async () => ({
        threadId: "block-1",
        status: "running",
        statusUpdatedAt: new Date(),
        pendingRequestCount: 0,
        pendingBackgroundTasks: 0,
        error: null,
      }),
    });

    await expect(
      handoffJobById(busyRunner.ctx, busyJob.id, { agent: "codex" }, busyJob.repoId),
    ).rejects.toThrow(/running again/);
    expect(busyRunner.closed).toEqual([]);
    expect(getJob(db, busyJob.key)?.state).toBe("needs_input");
  });
});

describe("session labels", () => {
  it("saves sessionLabel when a session is replaced on send, and updates it on PR rename", async () => {
    const job = addStarted({
      state: "queued",
      prUrl: PR_URL,
      baseBranch: "main",
      prBaseBranch: "main",
      sessionLabel: "openmill / repo/job-1",
    });
    const ctx = makeDeps({
      rex: makeRunner({
        send: async () => ({
          threadId: "block-2",
          sessionLabel: "openmill / repo/job-1 (reopened)",
          agentSessionId: "session-2",
        }),
        rename: async (_threadId, label) => `openmill / ${label}`,
      }),
    });

    launch(ctx, job.key, CONFIG);
    await ctx.launches.drain();

    const updated = getJob(db, job.key)!;

    expect(updated).toMatchObject({
      threadId: "block-2",
      sessionLabel: "openmill / repo/job-1 (reopened)",
      agentSessionId: "session-2",
      state: "running",
    });
    expect(latestRun(db, job.key)?.threadId).toBe("block-2");

    await savePrTitle(ctx, ctx.state.getJob(job.key)!, "Add profiles");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(getJob(db, job.key)).toMatchObject({
      prTitle: "Add profiles",
      sessionLabel: "openmill / #42 Add profiles",
    });
  });

  it("clears a stale sessionLabel when send replaces threadId without a new label", async () => {
    const job = addStarted({
      state: "queued",
      prUrl: PR_URL,
      baseBranch: "main",
      prBaseBranch: "main",
      sessionLabel: "openmill / old-tab",
    });
    const ctx = makeDeps({
      rex: makeRunner({
        send: async () => ({ threadId: "block-2" }),
      }),
    });

    launch(ctx, job.key, CONFIG);
    await ctx.launches.drain();

    expect(getJob(db, job.key)).toMatchObject({
      threadId: "block-2",
      sessionLabel: null,
    });
  });

  it("ignores an out-of-order rename when a newer PR title already landed", async () => {
    const job = addStarted({
      prUrl: PR_URL,
      sessionLabel: "openmill / repo/job-1",
    });
    const firstEntered = Promise.withResolvers<void>();
    const first = Promise.withResolvers<string>();
    const second = Promise.withResolvers<string>();
    const ctx = makeDeps({
      rex: makeRunner({
        rename: async (_threadId, label) => {
          if (label === "#42 First title") {
            firstEntered.resolve();

            return first.promise;
          }

          return second.promise;
        },
      }),
    });

    await savePrTitle(ctx, ctx.state.getJob(job.key)!, "First title");
    await firstEntered.promise;

    const afterFirst = ctx.state.getJob(job.key)!;

    await savePrTitle(ctx, afterFirst, "Second title");
    second.resolve("openmill / #42 Second title");
    await new Promise((resolve) => setTimeout(resolve, 10));
    first.resolve("openmill / #42 First title");
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(getJob(db, job.key)).toMatchObject({
      prTitle: "Second title",
      sessionLabel: "openmill / #42 Second title",
    });
  });

  it("reopens a closed needs_input tab idle on requeue without taking its first status as a turn", async () => {
    const job = addStarted(
      {
        state: "needs_input",
        blockedReason: "Which database?",
        pendingInputReason: "Which database?",
        sessionLabel: "openmill / repo/job-1",
      },
      { endedAt: new Date() },
    );
    const firstStatusAt = new Date();
    const liveCtx = makeDeps({
      rex: makeRunner({
        show: async () => makeSession({ status: "idle" }),
        reopen: async () => ({ threadId: "block-2", sessionLabel: "openmill / new" }),
      }),
    });

    await expect(requeueJobById(liveCtx, job.id, job.repoId, CONFIG)).rejects.toMatchObject({
      status: 409,
      message: expect.stringContaining("openmill / repo/job-1"),
    });

    const goneCtx = makeDeps({
      rex: makeRunner({
        show: async () => "gone",
        reopen: async () => ({
          threadId: "block-2",
          sessionLabel: "openmill / repo/job-1",
          agentSessionId: "session-2",
        }),
      }),
    });

    expect(await requeueJobById(goneCtx, job.id, job.repoId, CONFIG)).toEqual({
      state: "needs_input",
      reopened: true,
      sessionLabel: "openmill / repo/job-1",
    });
    expect(getJob(db, job.key)).toMatchObject({
      state: "needs_input",
      blockedReason: "Which database?",
      pendingInputReason: "Which database?",
      threadId: "block-2",
      sessionLabel: "openmill / repo/job-1",
      agentSessionId: "session-2",
    });
    expect(latestRun(db, job.key)?.threadId).toBe("block-2");

    await applySession(
      goneCtx,
      job.key,
      makeSession({ threadId: "block-2", statusUpdatedAt: firstStatusAt }),
    );
    expect(getJob(db, job.key)?.state).toBe("needs_input");
  });

  it("reopens a closed tab for a needs_input job with a PR when a question is pending, then allows clearing to done", async () => {
    const withQuestion = addStarted(
      {
        id: "with-q",
        state: "needs_input",
        prUrl: PR_URL,
        blockedReason: "Ship now?",
        pendingInputReason: "Ship now?",
      },
      { endedAt: new Date() },
    );
    const withoutQuestion = addStarted(
      {
        id: "no-q",
        state: "needs_input",
        prUrl: PR_URL,
        blockedReason: "follow-ups exhausted",
        pendingInputReason: null,
      },
      { endedAt: new Date() },
    );
    let reopened = 0;
    const ctx = makeDeps({
      rex: makeRunner({
        show: async (threadId) =>
          threadId === "block-2" ? makeSession({ threadId, status: "idle" }) : "gone",
        reopen: async () => {
          reopened += 1;

          return {
            threadId: "block-2",
            sessionLabel: "openmill / #42 Add OAuth",
            agentSessionId: "session-2",
          };
        },
      }),
    });

    expect(await requeueJobById(ctx, withQuestion.id, withQuestion.repoId, CONFIG)).toEqual({
      state: "needs_input",
      reopened: true,
      sessionLabel: "openmill / #42 Add OAuth",
    });
    expect(getJob(db, withQuestion.key)).toMatchObject({
      state: "needs_input",
      pendingInputReason: "Ship now?",
      threadId: "block-2",
      sessionLabel: "openmill / #42 Add OAuth",
    });

    // Once the reopened session is live, requeue clears the question and moves to done.
    expect(await requeueJobById(ctx, withQuestion.id, withQuestion.repoId, CONFIG)).toEqual({
      state: "done",
    });
    expect(getJob(db, withQuestion.key)).toMatchObject({
      state: "done",
      pendingInputReason: null,
      blockedReason: null,
    });

    // A PR job with no pending question moves straight to done without reopening.
    expect(await requeueJobById(ctx, withoutQuestion.id, withoutQuestion.repoId, CONFIG)).toEqual({
      state: "done",
    });
    expect(reopened).toBe(1);
  });

  it("backfills missing sessionLabel for pre-upgrade live jobs on reconcile", async () => {
    const live = addStarted({
      id: "live",
      state: "needs_input",
      threadId: "block-live",
      sessionLabel: null,
      updatedAt: new Date(1000),
    });
    const merged = addStarted({
      id: "merged",
      state: "merged",
      threadId: "block-merged",
      sessionLabel: null,
    });
    const described: string[] = [];
    const mill = new Mill({
      ...makeDeps({
        rex: makeRunner({
          show: async () => makeSession({ threadId: "block-live", status: "idle" }),
          describeSession: async (threadId) => {
            described.push(threadId);

            return `openmill / ${threadId}`;
          },
        }),
      }),
      config: { get: () => CONFIG },
    });

    await mill.reconcile();
    await mill.close();

    expect(described).toEqual(["block-live"]);
    expect(getJob(db, live.key)).toMatchObject({
      sessionLabel: "openmill / block-live",
      updatedAt: new Date(1000),
    });
    expect(getJob(db, merged.key)?.sessionLabel).toBeNull();
  });
});

describe("worktree cleanup", () => {
  it("closes the session first and keeps the worktree when that fails", async () => {
    const job = addStarted({ state: "cancelled" });
    let fail = true;
    const ctx = makeDeps({
      rex: makeRunner({
        show: async () => "gone",
        close: async () => {
          expect(existsSync(worktree)).toBe(true);

          if (fail) {
            throw new Error("no server");
          }
        },
      }),
    });

    const stateJob = ctx.state.getJob(job.key)!;

    await expect(removeWorktreeIfSafe(ctx, stateJob)).rejects.toThrow("no server");
    expect(existsSync(worktree)).toBe(true);

    fail = false;
    expect(await removeWorktreeIfSafe(ctx, stateJob)).toBeUndefined();
    expect(existsSync(worktree)).toBe(false);
  });
});

async function reconcileRunner(runner: Runner): Promise<void> {
  const mill = new Mill({
    ...makeDeps({ rex: runner }),
    config: { get: () => CONFIG },
  });

  await mill.reconcile();
  await mill.close();
}

describe("launches cut short by a crash", () => {
  it("attaches the session the runner had already created", async () => {
    addStarted({ id: "other", threadId: "block-other" });

    const job = addStarted({ threadId: null, agentSessionId: "session-1" });

    insertRun(db, { jobKey: job.key, threadId: "block-old" });

    const run = insertRun(db, { jobKey: job.key, deliveredAt: new Date() });
    const owned: string[] = [];

    await reconcileRunner(
      makeRunner({
        show: async () => makeSession({ status: "running" }),
        findSession: async ({ ownedThreadIds }) => {
          owned.push(...ownedThreadIds);

          return { threadId: "block-1", sessionLabel: "openmill / repo/job-1" };
        },
      }),
    );

    expect(owned.toSorted()).toEqual(["block-old", "block-other"]);
    expect(getJob(db, job.key)).toMatchObject({
      state: "running",
      threadId: "block-1",
      sessionLabel: "openmill / repo/job-1",
      agentSessionId: "session-1",
    });
    expect(latestRun(db, job.key)).toMatchObject({
      id: run.id,
      threadId: "block-1",
      endedAt: null,
    });
  });

  it("fails the job when there is no session, or the lookup fails", async () => {
    const missing = addStarted({ threadId: null });

    await reconcileRunner(makeRunner({ findSession: async () => undefined }));
    expect(getJob(db, missing.key)?.state).toBe("failed");
    expect(latestRun(db, missing.key)?.result?.reason).toMatch(/stopped before/);

    const unknown = addStarted({ id: "job-2", threadId: null });

    await reconcileRunner(
      makeRunner({
        findSession: async () => {
          throw new Error("no server");
        },
      }),
    );
    expect(getJob(db, unknown.key)?.state).toBe("failed");
    expect(latestRun(db, unknown.key)?.result?.reason).toMatch(/no server.*before you requeue/);
  });

  it("fails a job that never reached the runner without looking for a session", async () => {
    const job = addStarted({ threadId: null }, { deliveredAt: null });
    let searched = false;

    await reconcileRunner(
      makeRunner({
        findSession: async () => {
          searched = true;

          return undefined;
        },
      }),
    );

    expect(searched).toBe(false);
    expect(getJob(db, job.key)?.state).toBe("failed");
  });
});

it("sends reconcile failures to the injected notifier, not the desktop", async () => {
  addStarted();

  const sent: NotificationPayload[] = [];
  const mill = new Mill({
    ...makeDeps({}),
    config: { get: () => CONFIG },
    notifier: (payload) => sent.push(payload),
  });

  await mill.reconcile();
  await mill.close();

  expect(sent).toMatchObject([{ event: "failed", job: "job-1" }]);
});

it("fails a job at launch when its agent is too old", async () => {
  const job = addStarted({ state: "queued", agent: "codex", threadId: null });
  const ctx = makeDeps({
    rex: makeRunner({
      ready: async (agent) => ({ ok: false, reason: `${agent} is 0.1.0` }),
    }),
  });

  launch(ctx, job.key, CONFIG);
  await ctx.launches.drain();

  expect(getJob(db, job.key)?.state).toBe("failed");
  expect(latestRun(db, job.key)).toMatchObject({
    deliveredAt: null,
    result: { reason: expect.stringContaining("codex is 0.1.0") },
  });
});
