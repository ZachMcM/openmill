import { insertJob, openDb, setDependencies, updateJob, type Db } from "@openmill/db";
import { afterEach, beforeEach, expect, it } from "vitest";
import { listJobsView, showJob } from "./actions.ts";
import type { MillContext } from "./context.ts";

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
    repoPath,
    state,
    targetKind: "file",
    targetRef: `${id}.md`,
    branchName: `openmill/${id}`,
    worktreePath: `/worktrees/${id}`,
  });
}

it("links each listed job to its dependencies and tree parent, hidden or not", async () => {
  const ctx = { db } as MillContext;
  const a = addJob("a", "done");
  const b = addJob("b", "merged");
  const c = addJob("c", "running");
  const d = addJob("d", "queued");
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
  const ctx = { db } as MillContext;
  const base = addJob("base", "running", "/one");
  const one = addJob("shared", "queued", "/one");
  const two = addJob("shared", "queued", "/two");

  setDependencies(db, one.key, [base.key]);

  expect((await listJobsView(ctx, {})).jobs.map((job) => job.dependsOn)).toEqual([
    [],
    ["base"],
    [],
  ]);
  expect(showJob(ctx, one)).toMatchObject({ dependsOn: ["base"], parentId: "base" });
  expect(showJob(ctx, two)).toMatchObject({ dependsOn: [], parentId: null });
});
