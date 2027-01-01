import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_CONFIG } from "@openmill/core";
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
import { createEventBus } from "../sys/events.ts";
import { listJobsView, showJob } from "./actions.ts";
import { Mill } from "./index.ts";
import { graphFor } from "./session.ts";
import { makeMillDeps, makeRunner } from "./test-helpers.ts";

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
  const mill = new Mill({
    ...makeMillDeps({ db }),
    config: { get: () => ({ ...DEFAULT_CONFIG, workerName: "mac-studio" }) },
    events: createEventBus(),
  });

  await mill.reconcile();
  await mill.close();

  expect(read()).toEqual(
    before.map(({ job, runs }) => ({
      job: { ...job, workerId: "test-worker", workerName: "mac-studio" },
      runs,
    })),
  );
  expect((await listJobsView(db, { all: "true" })).jobs).toMatchObject([
    { id: "1", state: "done", runner: "t3", threadId: "t-1" },
    { id: "2", state: "merged", runner: "t3", threadId: "t-2" },
    { id: "3", state: "failed", runner: "t3", threadId: "t-3" },
  ]);
  expect(showJob(db, before[1]!.job)).toMatchObject({
    runner: "t3",
    agent: "claudeAgent",
    model: "anthropic/opus",
    threadLink: "https://example.com/threads/2",
    runs: [{ agent: "claudeAgent", result: { status: "done" } }],
  });
});

it("upgrades active legacy jobs to canonical repoId on reconcile and skips collisions", async () => {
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

  const mill = new Mill({
    ...makeMillDeps({ db }),
    config: { get: () => ({ ...DEFAULT_CONFIG, workerName: "mac-studio" }) },
    events: createEventBus(),
  });

  await mill.reconcile();
  await mill.close();

  expect(getJob(db, upgraded.key)).toMatchObject({
    repoId: "github.com/org/app",
    repoPath: repo,
    workerId: "test-worker",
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
    workerId: "test-worker",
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
    events: createEventBus(),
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

  const mill = new Mill({
    ...makeMillDeps({ db }),
    config: { get: () => DEFAULT_CONFIG },
    events: createEventBus(),
  });

  await mill.reconcile();
  await mill.close();

  expect(getJob(db, withRemote.key)?.repoId).toBe("github.com/org/app");
  expect(getJob(db, deletedDir.key)?.repoId).toBe(join(dir, "deleted-repo"));
});
