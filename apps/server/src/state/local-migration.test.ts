import { getJob, insertJob, openDb, type Db } from "@openmill/db";
import { afterEach, beforeEach, expect, it } from "vitest";
import { migrateLocalDb } from "./local-migration.ts";

let db: Db;

beforeEach(() => {
  db = openDb(":memory:");
});

afterEach(() => {
  db.close();
});

it("upgrades active legacy jobs to canonical repoId on local migration and skips collisions", async () => {
  const repo = "/repo";
  const upgraded = insertJob(db, {
    id: "feat-1",
    repoId: repo,
    repoPath: repo,
    targetKind: "prompt",
    targetRef: "upgrade me",
    branchName: "openmill/feat-1",
    worktreePath: "/wt-1",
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
    worktreePath: "/wt-2",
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
    worktreePath: "/wt-3",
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
    worktreePath: "/wt-4",
    runner: "rex",
    state: "merged",
  });

  await migrateLocalDb(db, {
    workerId: "w-1",
    workerName: "mac-studio",
    resolveRepoId: async (path) => (path === repo ? "github.com/org/app" : path),
  });

  expect(getJob(db, upgraded.key)).toMatchObject({
    repoId: "github.com/org/app",
    repoPath: repo,
    workerId: "w-1",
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
    workerId: "w-1",
    workerName: "mac-studio",
  });
});
