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
} from "@openmill/db";
import { afterEach, beforeEach, expect, it } from "vitest";
import { listJobsView, requeueJob, resolveJob, showJob } from "./actions.ts";
import { makeMillDeps } from "./test-helpers.ts";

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
  });
}

it("links each listed job to its dependencies and tree parent, hidden or not", async () => {
  const a = addJob("a", "done");
  const b = addJob("b", "merged");
  const c = addJob("c", "running");
  const d = addJob("d", "queued");
  const links = async (query: Parameters<typeof listJobsView>[1]) =>
    (await listJobsView(db, query)).jobs.map(({ id, dependsOn, parentId }) => [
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

  expect((await listJobsView(db, {})).jobs.map((job) => job.dependsOn)).toEqual([[], ["base"], []]);
  expect(showJob(db, one)).toMatchObject({ dependsOn: ["base"], parentId: "base" });
  expect(showJob(db, two)).toMatchObject({ dependsOn: [], parentId: null });
});

it("shows every run of a job, oldest first", () => {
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

  expect(showJob(db, job)).toMatchObject({ ...agent, lastResult: null });
  expect(showJob(db, job).runs).toEqual([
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
  const ctx = makeMillDeps({ db });
  const add = (id: string, state: string) => {
    const { key } = addJob(id, state);

    updateJob(db, key, { prUrl: `https://github.com/org/repo/pull/${id}` });
    insertRun(db, { jobKey: key, kind: "followup", gate: "closed", startSha: "abc" });

    return getJob(db, key)!;
  };
  const failed = add("failed", "failed");
  const waiting = add("waiting", "needs_input");
  const unpushed = add("unpushed", "awaiting_push");

  expect(await requeueJob(ctx, failed, DEFAULT_CONFIG)).toEqual({ state: "queued" });
  expect(getJob(db, failed.key)?.nextRun).toMatchObject({ gate: "closed", resume: true });
  expect(await requeueJob(ctx, waiting, DEFAULT_CONFIG)).toEqual({ state: "done" });

  await expect(requeueJob(ctx, unpushed, DEFAULT_CONFIG)).rejects.toMatchObject({
    status: 409,
    message: expect.stringMatching(/detects it automatically.*openmill show unpushed/),
  });
  updateJob(db, unpushed.key, { sessionLabel: "openmill / #7 Fix push" });
  await expect(requeueJob(ctx, getJob(db, unpushed.key)!, DEFAULT_CONFIG)).rejects.toMatchObject({
    status: 409,
    message: expect.stringContaining("openmill / #7 Fix push"),
  });
  expect(showJob(db, getJob(db, unpushed.key)!).sessionLabel).toBe("openmill / #7 Fix push");
  expect(getJob(db, unpushed.key)).toMatchObject({ state: "awaiting_push", nextRun: null });
});

it("won't requeue a failed T3 Code job, and leaves it as it was", async () => {
  const { key } = addJob("old", "failed");

  updateJob(db, key, { runner: "t3", agent: "claudeAgent", threadId: "t-1", prUrl: "https://pr" });

  const job = getJob(db, key)!;

  await expect(requeueJob(makeMillDeps({ db }), job, DEFAULT_CONFIG)).rejects.toMatchObject({
    status: 409,
    message: expect.stringContaining("--id old --force"),
  });
  expect(showJob(db, getJob(db, key)!)).toMatchObject({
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

    const legacy = insertJob(db, {
      id: "auth",
      repoId: repo,
      repoPath: repo,
      state: "merged",
      targetKind: "file",
      targetRef: "auth.md",
      branchName: "openmill/auth",
      worktreePath: "/worktrees/auth-old",
      runner: "rex",
    });
    const active = insertJob(db, {
      id: "auth",
      repoId: "github.com/org/app",
      repoPath: repo,
      state: "running",
      targetKind: "file",
      targetRef: "auth.md",
      branchName: "openmill/auth",
      worktreePath: "/worktrees/auth-new",
      runner: "rex",
    });

    expect((await resolveJob(db, "auth", repo)).key).toBe(active.key);
    expect((await resolveJob(db, "auth", "github.com/org/app")).key).toBe(active.key);
    expect((await resolveJob(db, "auth", { repoId: repo })).key).toBe(legacy.key);
    expect((await resolveJob(db, "auth", { repoId: "github.com/org/app" })).key).toBe(active.key);
    await expect(resolveJob(db, "auth", { repoId: "github.com/org/other" })).rejects.toMatchObject({
      status: 404,
    });
    expect(legacy.key).not.toBe(active.key);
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

    expect((await resolveJob(db, "auth", cloneA)).key).toBe(jobA.key);
    expect((await resolveJob(db, "auth", cloneB)).key).toBe(jobB.key);
    expect((await listJobsView(db, { repo: cloneB, all: "true" })).jobs.map((j) => j.repo)).toEqual(
      [cloneA, cloneB],
    );
  } finally {
    rmSync(cloneA, { recursive: true, force: true });
    rmSync(cloneB, { recursive: true, force: true });
  }
});
