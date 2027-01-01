import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_CONFIG, stackedOn } from "@openmill/core";
import {
  getJob,
  insertJob,
  insertRun,
  listDependencies,
  listJobs,
  listRuns,
  openDb,
  saveObservation,
  setDependencies,
  type Db,
} from "@openmill/db";
import { afterEach, beforeEach, expect, it } from "vitest";
import { migrateLocalDb } from "../worker/local-migration.ts";
import { listJobsView, showJobById } from "./actions.ts";
import { Mill } from "./index.ts";
import { graphFor } from "./scheduling.ts";
import { TEST_WORKER_ID, makeConnectedState, makeMillDeps, makeRunner } from "./test-helpers.ts";

let dir: string;
let db: Db;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "openmill-history-"));
  db = openDb(join(dir, "openmill.db"));
});

afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

function addHistorical(id: string, state: string) {
  const prUrl = `https://github.com/org/repo/pull/${id}`;
  const { key } = insertJob(db, {
    id,
    repoId: "/repo",
    repoPath: "/repo",
    targetKind: "prompt",
    targetRef: "Do the work",
    branchName: `openmill/${id}`,
    worktreePath: join(dir, id),
    runner: "t3",
    agent: "claudeAgent",
    model: "anthropic/opus",
    state,
    prUrl,
    prBaseBranch: "main",
    threadId: `t-${id}`,
    threadLink: `https://example.com/threads/${id}`,
  });

  insertRun(db, {
    jobKey: key,
    agent: "claudeAgent",
    threadId: `t-${id}`,
    runnerRunId: `r-${id}`,
    endedAt: new Date(),
    result: { status: "done" },
  });
  // Failing CI would start a follow-up on a job whose runner is available.
  saveObservation(db, {
    jobKey: key,
    prUrl,
    polledAt: new Date(),
    state: "OPEN",
    headSha: "abc",
    checks: {
      state: "FAILURE",
      checks: [{ name: "ci", status: "COMPLETED", conclusion: "FAILURE" }],
    },
    unresolvedThreads: [],
  });
}

it("starts up with T3 Code jobs in the database and leaves them and their runs as they were", async () => {
  addHistorical("1", "done");
  addHistorical("2", "merged");
  addHistorical("3", "failed");

  const read = () => listJobs(db).map((job) => ({ job, runs: listRuns(db, job.key) }));
  const before = read();

  await migrateLocalDb(db, { workerId: TEST_WORKER_ID, workerName: "mac-studio" });

  const ctx = makeMillDeps({ db });

  await migrateLocalDb(db, { workerId: TEST_WORKER_ID, workerName: "test-host" });
  const mill = new Mill({
    ...ctx,
    config: { get: () => ({ ...DEFAULT_CONFIG, workerName: "mac-studio" }) },
  });

  await mill.reconcile();
  await mill.close();

  expect(read()).toEqual(
    before.map(({ job, runs }) => ({
      job: { ...job, workerId: TEST_WORKER_ID, workerName: "mac-studio" },
      runs,
    })),
  );
  expect((await listJobsView(ctx, { all: "true" })).jobs).toMatchObject([
    { id: "1", state: "done", runner: "t3", threadId: "t-1" },
    { id: "2", state: "merged", runner: "t3", threadId: "t-2" },
    { id: "3", state: "failed", runner: "t3", threadId: "t-3" },
  ]);
  expect(await showJobById(ctx, "2", "/repo")).toMatchObject({
    runner: "t3",
    agent: "claudeAgent",
    model: "anthropic/opus",
    threadLink: "https://example.com/threads/2",
    runs: [{ agent: "claudeAgent", result: { status: "done" } }],
  });
});

it("upgrades active legacy jobs to canonical repoId on local migration and skips collisions", async () => {
  const repo = realpathSync(mkdtempSync(join(dir, "repo-")));

  execFileSync("git", ["init", "-q"], { cwd: repo });
  execFileSync("git", ["remote", "add", "origin", "git@github.com:Org/App.git"], { cwd: repo });

  const upgraded = insertJob(db, {
    id: "feat-1",
    repoId: repo,
    repoPath: repo,
    targetKind: "prompt",
    targetRef: "upgrade me",
    branchName: "openmill/feat-1",
    worktreePath: join(dir, "wt-1"),
    runner: "rex",
    state: "done",
    prUrl: "https://github.com/org/app/pull/1",
  });
  const colliding = insertJob(db, {
    id: "clash",
    repoId: repo,
    repoPath: repo,
    targetKind: "prompt",
    targetRef: "legacy clash",
    branchName: "openmill/clash",
    worktreePath: join(dir, "wt-2"),
    runner: "rex",
    state: "done",
    prUrl: "https://github.com/org/app/pull/2",
  });
  const existing = insertJob(db, {
    id: "clash",
    repoId: "github.com/org/app",
    repoPath: "/other/app",
    targetKind: "prompt",
    targetRef: "already canonical",
    branchName: "openmill/clash",
    worktreePath: join(dir, "wt-3"),
    runner: "rex",
    state: "done",
    prUrl: "https://github.com/org/app/pull/3",
    workerId: "other-worker",
    workerName: "linux-box",
  });
  const finished = insertJob(db, {
    id: "old",
    repoId: repo,
    repoPath: repo,
    targetKind: "prompt",
    targetRef: "merged long ago",
    branchName: "openmill/old",
    worktreePath: join(dir, "wt-4"),
    runner: "rex",
    state: "merged",
  });

  await migrateLocalDb(db, { workerId: TEST_WORKER_ID, workerName: "mac-studio" });

  expect(getJob(db, upgraded.key)).toMatchObject({
    repoId: "github.com/org/app",
    repoPath: repo,
    workerId: TEST_WORKER_ID,
    workerName: "mac-studio",
  });
  expect(getJob(db, colliding.key)?.repoId).toBe(repo);
  expect(getJob(db, existing.key)).toMatchObject({
    repoId: "github.com/org/app",
    workerId: "other-worker",
    workerName: "linux-box",
  });
  expect(getJob(db, finished.key)).toMatchObject({
    repoId: "github.com/org/app",
    workerId: TEST_WORKER_ID,
    workerName: "mac-studio",
  });
});

it("defers colliding dependency components together so blocked children never launch early", async () => {
  const cloneA = realpathSync(mkdtempSync(join(dir, "clone-a-")));
  const cloneB = realpathSync(mkdtempSync(join(dir, "clone-b-")));

  for (const repo of [cloneA, cloneB]) {
    execFileSync("git", ["init", "-q"], { cwd: repo });
    execFileSync("git", ["remote", "add", "origin", "git@github.com:Org/App.git"], { cwd: repo });
  }

  const parentA = insertJob(db, {
    id: "parent",
    repoId: cloneA,
    repoPath: cloneA,
    targetKind: "prompt",
    targetRef: "parent a",
    branchName: "openmill/parent",
    worktreePath: join(dir, "wt-pa"),
    runner: "rex",
    agent: "claude",
    state: "failed",
  });
  const childA = insertJob(db, {
    id: "child",
    repoId: cloneA,
    repoPath: cloneA,
    targetKind: "prompt",
    targetRef: "child a",
    branchName: "openmill/child",
    worktreePath: join(dir, "wt-ca"),
    runner: "rex",
    agent: "claude",
    state: "queued",
  });
  const parentB = insertJob(db, {
    id: "parent",
    repoId: cloneB,
    repoPath: cloneB,
    targetKind: "prompt",
    targetRef: "parent b",
    branchName: "openmill/parent",
    worktreePath: join(dir, "wt-pb"),
    runner: "rex",
    agent: "claude",
    state: "failed",
  });

  setDependencies(db, childA.key, [parentA.key]);

  const started: string[] = [];

  await migrateLocalDb(db, { workerId: TEST_WORKER_ID, workerName: "test-host" });
  const mill = new Mill({
    ...makeMillDeps({
      db,
      runners: {
        rex: makeRunner({
          start: async (input) => {
            started.push(input.jobId);

            return { threadId: "t-1", sessionLabel: "openmill / child" };
          },
        }),
      },
    }),
    config: { get: () => ({ ...DEFAULT_CONFIG, agent: "claude" }) },
  });

  await mill.reconcile();
  await mill.close();

  expect(started).toEqual([]);
  expect(getJob(db, parentA.key)?.repoId).toBe(cloneA);
  expect(getJob(db, childA.key)?.repoId).toBe(cloneA);
  expect(getJob(db, childA.key)?.state).toBe("blocked");
  expect(getJob(db, parentB.key)?.repoId).toBe(cloneB);
});

it("keeps graphFor edges isolated by row key when two repos share job IDs", () => {
  const a1 = insertJob(db, {
    id: "a",
    repoId: "github.com/org/one",
    repoPath: "/one",
    targetKind: "prompt",
    targetRef: "a",
    branchName: "openmill/a",
    worktreePath: "/wt/1a",
    runner: "rex",
  });
  const b1 = insertJob(db, {
    id: "b",
    repoId: "github.com/org/one",
    repoPath: "/one",
    targetKind: "prompt",
    targetRef: "b",
    branchName: "openmill/b",
    worktreePath: "/wt/1b",
    runner: "rex",
  });
  const a2 = insertJob(db, {
    id: "a",
    repoId: "github.com/org/two",
    repoPath: "/two",
    targetKind: "prompt",
    targetRef: "a",
    branchName: "openmill/a",
    worktreePath: "/wt/2a",
    runner: "rex",
  });
  const b2 = insertJob(db, {
    id: "b",
    repoId: "github.com/org/two",
    repoPath: "/two",
    targetKind: "prompt",
    targetRef: "b",
    branchName: "openmill/b",
    worktreePath: "/wt/2b",
    runner: "rex",
  });

  setDependencies(db, b1.key, [a1.key]);

  const graphTwo = graphFor([a2, b2], listDependencies(db));

  expect(graphTwo.get("b")).toEqual([]);
});

it("repairs empty repoId rows left by a downgrade during reconcile", async () => {
  const repo = realpathSync(mkdtempSync(join(dir, "repo-empty-")));

  execFileSync("git", ["init", "-q"], { cwd: repo });
  execFileSync("git", ["remote", "add", "origin", "git@github.com:Org/App.git"], { cwd: repo });

  const withRemote = insertJob(db, {
    id: "a",
    repoId: "",
    repoPath: repo,
    targetKind: "prompt",
    targetRef: "a",
    branchName: "openmill/a",
    worktreePath: join(dir, "wt-a"),
    runner: "rex",
    state: "done",
  });
  const deletedDir = insertJob(db, {
    id: "b",
    repoId: "",
    repoPath: join(dir, "deleted-repo"),
    targetKind: "prompt",
    targetRef: "b",
    branchName: "openmill/b",
    worktreePath: join(dir, "wt-b"),
    runner: "rex",
    state: "merged",
  });

  await migrateLocalDb(db, { workerId: TEST_WORKER_ID, workerName: "test-host" });
  const mill = new Mill({
    ...makeMillDeps({ db }),
    config: { get: () => DEFAULT_CONFIG },
  });

  await mill.reconcile();
  await mill.close();

  expect(getJob(db, withRemote.key)?.repoId).toBe("github.com/org/app");
  expect(getJob(db, deletedDir.key)?.repoId).toBe(join(dir, "deleted-repo"));
});

it("keeps PR stacks without explicit dependency edges deferred together on collision", async () => {
  const cloneA = realpathSync(mkdtempSync(join(dir, "stack-a-")));
  const cloneB = realpathSync(mkdtempSync(join(dir, "stack-b-")));

  for (const repo of [cloneA, cloneB]) {
    execFileSync("git", ["init", "-q"], { cwd: repo });
    execFileSync("git", ["remote", "add", "origin", "git@github.com:Org/App.git"], { cwd: repo });
  }

  const parentA = insertJob(db, {
    id: "parent",
    repoId: cloneA,
    repoPath: cloneA,
    targetKind: "pr",
    targetRef: "https://github.com/org/app/pull/10",
    branchName: "feat/parent",
    prBaseBranch: "main",
    worktreePath: join(dir, "wt-sp-a"),
    runner: "rex",
    state: "done",
    prUrl: "https://github.com/org/app/pull/10",
  });
  const childA = insertJob(db, {
    id: "child",
    repoId: cloneA,
    repoPath: cloneA,
    targetKind: "pr",
    targetRef: "https://github.com/org/app/pull/11",
    branchName: "feat/child",
    prBaseBranch: "feat/parent",
    worktreePath: join(dir, "wt-sc-a"),
    runner: "rex",
    state: "done",
    prUrl: "https://github.com/org/app/pull/11",
  });

  insertJob(db, {
    id: "parent",
    repoId: cloneB,
    repoPath: cloneB,
    targetKind: "pr",
    targetRef: "https://github.com/org/app/pull/12",
    branchName: "feat/parent-b",
    prBaseBranch: "main",
    worktreePath: join(dir, "wt-sp-b"),
    runner: "rex",
    state: "done",
    prUrl: "https://github.com/org/app/pull/12",
  });

  await migrateLocalDb(db, { workerId: TEST_WORKER_ID, workerName: "test-host" });
  const mill = new Mill({
    ...makeMillDeps({ db }),
    config: { get: () => DEFAULT_CONFIG },
  });

  await mill.close();

  const updatedParent = getJob(db, parentA.key)!;
  const updatedChild = getJob(db, childA.key)!;

  expect(updatedParent.repoId).toBe(cloneA);
  expect(updatedChild.repoId).toBe(cloneA);
  expect(stackedOn(updatedChild, updatedParent)).toBe(true);
});

it("prepare backfills legacy metadata without starting queued jobs until start runs", async () => {
  const repo = realpathSync(mkdtempSync(join(dir, "prepare-")));

  execFileSync("git", ["init", "-q"], { cwd: repo });
  execFileSync("git", ["remote", "add", "origin", "git@github.com:Org/App.git"], { cwd: repo });

  const job = insertJob(db, {
    id: "queued-job",
    repoId: repo,
    repoPath: repo,
    targetKind: "prompt",
    targetRef: "run later",
    baseBranch: "main",
    prBaseBranch: "main",
    branchName: "openmill/queued-job",
    worktreePath: join(dir, "wt-q"),
    runner: "rex",
    agent: "claude",
    state: "queued",
  });

  const started: string[] = [];

  await migrateLocalDb(db, { workerId: TEST_WORKER_ID, workerName: "test-host" });
  const mill = new Mill({
    ...makeMillDeps({
      db,
      state: await makeConnectedState(db),
      runners: {
        rex: makeRunner({
          start: async (input) => {
            started.push(input.jobId);

            return { threadId: "t-q", sessionLabel: "openmill / queued-job" };
          },
        }),
      },
    }),
    config: { get: () => ({ ...DEFAULT_CONFIG, agent: "claude" }) },
  });

  expect(getJob(db, job.key)).toMatchObject({
    repoId: "github.com/org/app",
    workerId: "test-worker",
    state: "queued",
  });
  expect(started).toEqual([]);

  mill.schedule();
  await mill.close();
  expect(started).toEqual(["queued-job"]);
});

it("enforces per-checkout concurrency limits rather than using the oldest row's repoPath", async () => {
  const cloneA = "/clones/a";
  const cloneB = "/clones/b";

  // Older finished job on cloneA has high concurrency; cloneB is capped at 1 and already running 1.
  insertJob(db, {
    id: "old-a",
    repoId: "github.com/org/app",
    repoPath: cloneA,
    targetKind: "prompt",
    targetRef: "done",
    branchName: "openmill/old-a",
    worktreePath: join(dir, "wt-oa"),
    runner: "rex",
    agent: "claude",
    state: "merged",
  });
  insertJob(db, {
    id: "run-b",
    repoId: "github.com/org/app",
    repoPath: cloneB,
    targetKind: "prompt",
    targetRef: "running",
    branchName: "openmill/run-b",
    worktreePath: join(dir, "wt-rb"),
    runner: "rex",
    agent: "claude",
    state: "running",
    threadId: "t-rb",
  });
  const queuedB = insertJob(db, {
    id: "wait-b",
    repoId: "github.com/org/app",
    repoPath: cloneB,
    targetKind: "prompt",
    targetRef: "queued on b",
    baseBranch: "main",
    prBaseBranch: "main",
    branchName: "openmill/wait-b",
    worktreePath: join(dir, "wt-wb"),
    runner: "rex",
    agent: "claude",
    state: "queued",
  });
  const queuedA = insertJob(db, {
    id: "go-a",
    repoId: "github.com/org/app",
    repoPath: cloneA,
    targetKind: "prompt",
    targetRef: "queued on a",
    baseBranch: "main",
    prBaseBranch: "main",
    branchName: "openmill/go-a",
    worktreePath: join(dir, "wt-ga"),
    runner: "rex",
    agent: "claude",
    state: "queued",
  });

  const started: string[] = [];

  await migrateLocalDb(db, { workerId: TEST_WORKER_ID, workerName: "test-host" });
  const mill = new Mill({
    ...makeMillDeps({
      db,
      state: await makeConnectedState(db),
      runners: {
        rex: makeRunner({
          start: async (input) => {
            started.push(input.jobId);

            return { threadId: `t-${input.jobId}`, sessionLabel: `openmill / ${input.jobId}` };
          },
        }),
      },
    }),
    config: {
      get: () => ({
        ...DEFAULT_CONFIG,
        concurrency: 4,
        agent: "claude",
        repos: {
          [cloneA]: { concurrency: 3 },
          [cloneB]: { concurrency: 1 },
        },
      }),
    },
  });

  mill.schedule();
  await mill.close();

  expect(started).toEqual(["go-a"]);
  expect(getJob(db, queuedA.key)?.state).not.toBe("queued");
  expect(getJob(db, queuedB.key)?.state).toBe("queued");
});

it("keeps jobs blocked when a persisted dependency points outside their repoId group", async () => {
  const parent = insertJob(db, {
    id: "parent",
    repoId: "/legacy/app",
    repoPath: "/legacy/app",
    targetKind: "prompt",
    targetRef: "parent",
    branchName: "openmill/parent",
    worktreePath: join(dir, "wt-p"),
    runner: "rex",
    agent: "claude",
    state: "done",
    prUrl: "https://github.com/org/app/pull/1",
  });
  const child = insertJob(db, {
    id: "child",
    repoId: "github.com/org/app",
    repoPath: "/legacy/app",
    targetKind: "prompt",
    targetRef: "child",
    branchName: "openmill/child",
    worktreePath: join(dir, "wt-c"),
    runner: "rex",
    agent: "claude",
    state: "queued",
  });
  const grandchild = insertJob(db, {
    id: "grandchild",
    repoId: "github.com/org/app",
    repoPath: "/legacy/app",
    targetKind: "prompt",
    targetRef: "grandchild",
    branchName: "openmill/grandchild",
    worktreePath: join(dir, "wt-gc"),
    runner: "rex",
    agent: "claude",
    state: "queued",
  });

  setDependencies(db, child.key, [parent.key]);
  setDependencies(db, grandchild.key, [child.key]);

  const started: string[] = [];

  await migrateLocalDb(db, { workerId: TEST_WORKER_ID, workerName: "test-host" });
  const mill = new Mill({
    ...makeMillDeps({
      db,
      state: await makeConnectedState(db),
      runners: {
        rex: makeRunner({
          start: async (input) => {
            started.push(input.jobId);

            return { threadId: `t-${input.jobId}`, sessionLabel: `openmill / ${input.jobId}` };
          },
        }),
      },
    }),
    config: { get: () => ({ ...DEFAULT_CONFIG, agent: "claude" }) },
  });

  mill.schedule();
  await mill.close();

  expect(started).toEqual([]);
  expect(getJob(db, child.key)).toMatchObject({
    state: "blocked",
    blockedReason: "dependency parent (/legacy/app) is in another repo group",
  });
  expect(getJob(db, grandchild.key)).toMatchObject({
    state: "blocked",
    blockedReason: "dependency child is blocked",
  });
});
