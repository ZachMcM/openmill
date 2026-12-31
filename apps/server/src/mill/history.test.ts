import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_CONFIG } from "@openmill/core";
import {
  getJob,
  insertJob,
  insertRun,
  listJobs,
  listRuns,
  openDb,
  saveObservation,
  type Db,
} from "@openmill/db";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createEventBus } from "../sys/events.ts";
import { listJobsView, showJob } from "./actions.ts";
import { Mill } from "./index.ts";
import { makeMillDeps } from "./test-helpers.ts";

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
    repoId: repo,
    workerId: "test-worker",
    workerName: "mac-studio",
  });
});
