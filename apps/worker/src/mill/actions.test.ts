import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_CONFIG } from "@openmill/core";
import {
  getJob,
  insertJob,
  insertRun,
  openDb,
  setDependencies,
  updateJob,
  type Db,
} from "@openmill/server/testing";
import { afterEach, beforeEach, expect, it } from "vitest";
import { listJobsView, requeueJobById, showJobById } from "./actions.ts";
import { TEST_WORKER_ID, makeMillDeps } from "./test-helpers.ts";

let db: Db;

beforeEach(() => {
  db = openDb(":memory:");
});

afterEach(() => {
  db.close();
});

function addJob(id: string, state: string, repoPath = "/repo") {
  return insertJob(db, {
    id,
    repoId: repoPath,
    repoPath,
    state,
    targetKind: "file",
    targetRef: `${id}.md`,
    branchName: `openmill/${id}`,
    worktreePath: `/worktrees/${id}`,
    runner: "rex",
    workerId: TEST_WORKER_ID,
  });
}

it("links each listed job to its dependencies and tree parent, hidden or not", async () => {
  const a = addJob("a", "done");
  const b = addJob("b", "merged");
  const c = addJob("c", "running");
  const d = addJob("d", "queued");
  const ctx = makeMillDeps({ db });
  const links = async (query: Parameters<typeof listJobsView>[1]) =>
    (await listJobsView(ctx, query)).jobs.map(({ id, dependsOn, parentId }) => [
      id,
      dependsOn,
      parentId,
    ]);

  setDependencies(db, b.key, [a.key]);
  setDependencies(db, c.key, [b.key, a.key]);
  setDependencies(db, d.key, [c.key]);

  expect(await links({ all: "true" })).toEqual([
    ["a", [], null],
    ["b", ["a"], "a"],
    ["c", ["a", "b"], "b"],
    ["d", ["c"], "c"],
  ]);
  // b is merged and hidden, so c moves up to a.
  expect(await links({})).toEqual([
    ["a", [], null],
    ["c", ["a", "b"], "a"],
    ["d", ["c"], "c"],
  ]);
  // c is only filtered out, so d still points at it.
  expect(await links({ state: "queued" })).toEqual([["d", ["c"], "c"]]);

  updateJob(db, a.key, { state: "merged" });
  expect(await links({ state: "running" })).toEqual([["c", ["a", "b"], null]]);
});

it("keeps dependencies apart when two repos share a job ID", async () => {
  const base = addJob("base", "running", "/one");
  const one = addJob("shared", "queued", "/one");
  const two = addJob("shared", "queued", "/two");

  setDependencies(db, one.key, [base.key]);

  const ctx = makeMillDeps({ db });

  expect((await listJobsView(ctx, {})).jobs.map((job) => job.dependsOn)).toEqual([
    [],
    ["base"],
    [],
  ]);
  expect(await showJobById(ctx, one.id, one.repoId)).toMatchObject({
    dependsOn: ["base"],
    parentId: "base",
  });
  expect(await showJobById(ctx, two.id, two.repoId)).toMatchObject({
    dependsOn: [],
    parentId: null,
  });
});

it("shows every run of a job, oldest first", async () => {
  const job = addJob("a", "running");
  const other = addJob("b", "running");
  const trigger = { reviewId: "r1", threads: ["t1"], checks: ["lint"], headSha: "abc" };
  const agent = { agent: "claude", model: "opus", effort: "high" };

  const first = insertRun(db, {
    jobKey: job.key,
    startedAt: new Date(1000),
    deliveredAt: new Date(2000),
    endedAt: new Date(3000),
    result: { status: "failed", reason: "the agent exited" },
  });

  insertRun(db, { jobKey: other.key });

  const second = insertRun(db, {
    jobKey: job.key,
    ...agent,
    kind: "followup",
    trigger,
    gate: "closed",
    startedAt: new Date(4000),
  });

  const ctx = makeMillDeps({ db });
  const detail = await showJobById(ctx, job.id, job.repoId);

  expect(detail).toMatchObject({ ...agent, lastResult: null });
  expect(detail.runs).toEqual([
    {
      id: first.id,
      kind: "feature",
      agent: null,
      model: null,
      effort: null,
      gate: null,
      trigger: null,
      startedAt: 1000,
      deliveredAt: 2000,
      endedAt: 3000,
      result: { status: "failed", reason: "the agent exited" },
    },
    {
      id: second.id,
      kind: "followup",
      ...agent,
      gate: "closed",
      trigger,
      startedAt: 4000,
      deliveredAt: null,
      endedAt: null,
      result: null,
    },
  ]);
});

it("requeues failed and needs_input jobs but leaves the push of an awaiting_push job to the user", async () => {
  const add = (id: string, state: string) => {
    const { key } = addJob(id, state);

    updateJob(db, key, { prUrl: `https://github.com/org/repo/pull/${id}` });
    insertRun(db, { jobKey: key, kind: "followup", gate: "closed", startSha: "abc" });

    return getJob(db, key)!;
  };
  const failed = add("failed", "failed");
  const waiting = add("waiting", "needs_input");
  const unpushed = add("unpushed", "awaiting_push");
  const ctx = makeMillDeps({ db });

  expect(await requeueJobById(ctx, failed.id, failed.repoId, DEFAULT_CONFIG)).toEqual({
    state: "queued",
  });
  expect(getJob(db, failed.key)?.nextRun).toMatchObject({ gate: "closed", resume: true });
  expect(await requeueJobById(ctx, waiting.id, waiting.repoId, DEFAULT_CONFIG)).toEqual({
    state: "done",
  });

  await expect(
    requeueJobById(ctx, unpushed.id, unpushed.repoId, DEFAULT_CONFIG),
  ).rejects.toMatchObject({
    status: 409,
    message: expect.stringMatching(/detects it automatically.*openmill show unpushed/),
  });
  updateJob(db, unpushed.key, { sessionLabel: "openmill / #7 Fix push" });
  await ctx.state.refresh();
  await expect(
    requeueJobById(ctx, unpushed.id, unpushed.repoId, DEFAULT_CONFIG),
  ).rejects.toMatchObject({
    status: 409,
    message: expect.stringContaining("openmill / #7 Fix push"),
  });
  expect((await showJobById(ctx, unpushed.id, unpushed.repoId)).sessionLabel).toBe(
    "openmill / #7 Fix push",
  );
  expect(getJob(db, unpushed.key)).toMatchObject({ state: "awaiting_push", nextRun: null });
});

it("won't requeue a failed T3 Code job, and leaves it as it was", async () => {
  const { key } = addJob("old", "failed");

  updateJob(db, key, { runner: "t3", agent: "claudeAgent", threadId: "t-1", prUrl: "https://pr" });

  const job = getJob(db, key)!;
  const ctx = makeMillDeps({ db });

  await expect(requeueJobById(ctx, job.id, job.repoId, DEFAULT_CONFIG)).rejects.toMatchObject({
    status: 409,
    message: expect.stringContaining("--id old --force"),
  });
  expect(await showJobById(ctx, job.id, job.repoId)).toMatchObject({
    state: "failed",
    runner: "t3",
    agent: "claudeAgent",
    threadId: "t-1",
  });
});

it("prefers the canonical repoId match over a legacy repoPath row with the same id", async () => {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "openmill-resolve-")));

  try {
    execFileSync("git", ["init", "-q"], { cwd: repo });
    execFileSync("git", ["remote", "add", "origin", "git@github.com:Org/App.git"], { cwd: repo });

    insertJob(db, {
      id: "auth",
      repoId: repo,
      repoPath: repo,
      state: "merged",
      targetKind: "file",
      targetRef: "auth.md",
      branchName: "openmill/auth",
      worktreePath: "/worktrees/auth-old",
      runner: "rex",
      workerId: TEST_WORKER_ID,
    });
    insertJob(db, {
      id: "auth",
      repoId: "github.com/org/app",
      repoPath: repo,
      state: "running",
      targetKind: "file",
      targetRef: "auth.md",
      branchName: "openmill/auth",
      worktreePath: "/worktrees/auth-new",
      runner: "rex",
      workerId: TEST_WORKER_ID,
    });

    const ctx = makeMillDeps({ db });

    expect((await showJobById(ctx, "auth", repo)).worktree).toBe("/worktrees/auth-new");
    expect((await showJobById(ctx, "auth", "github.com/org/app")).worktree).toBe(
      "/worktrees/auth-new",
    );
    expect((await showJobById(ctx, "auth", { repoId: repo })).worktree).toBe("/worktrees/auth-old");
    expect((await showJobById(ctx, "auth", { repoId: "github.com/org/app" })).worktree).toBe(
      "/worktrees/auth-new",
    );
    await expect(
      showJobById(ctx, "auth", { repoId: "github.com/org/other" }),
    ).rejects.toMatchObject({ status: 404 });
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

it("honors the exact checkout path when two checkouts of the same origin share an id", async () => {
  const cloneA = realpathSync(mkdtempSync(join(tmpdir(), "openmill-resolve-a-")));
  const cloneB = realpathSync(mkdtempSync(join(tmpdir(), "openmill-resolve-b-")));

  try {
    for (const repo of [cloneA, cloneB]) {
      execFileSync("git", ["init", "-q"], { cwd: repo });
      execFileSync("git", ["remote", "add", "origin", "git@github.com:Org/App.git"], { cwd: repo });
    }

    const jobA = insertJob(db, {
      id: "auth",
      repoId: "github.com/org/app",
      repoPath: cloneA,
      state: "running",
      targetKind: "file",
      targetRef: "auth.md",
      branchName: "openmill/auth",
      worktreePath: "/worktrees/auth-a",
      runner: "rex",
    });
    const jobB = insertJob(db, {
      id: "auth",
      repoId: cloneB,
      repoPath: cloneB,
      state: "running",
      targetKind: "file",
      targetRef: "auth.md",
      branchName: "openmill/auth",
      worktreePath: "/worktrees/auth-b",
      runner: "rex",
    });

    const ctx = makeMillDeps({ db });

    expect((await showJobById(ctx, "auth", cloneA)).worktree).toBe(jobA.worktreePath);
    expect((await showJobById(ctx, "auth", cloneB)).worktree).toBe(jobB.worktreePath);
    expect(
      (await listJobsView(ctx, { repo: cloneB, all: "true" })).jobs.map((j) => j.repo),
    ).toEqual([cloneA, cloneB]);
  } finally {
    rmSync(cloneA, { recursive: true, force: true });
    rmSync(cloneB, { recursive: true, force: true });
  }
});
