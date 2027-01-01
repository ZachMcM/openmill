import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_CONFIG, type StateJob, type StateRestack, type StateRun } from "@openmill/core";
import {
  getJob,
  insertJob,
  insertRun,
  openDb,
  updateJob,
  type Db,
  type Job,
} from "@openmill/server/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { MillDeps } from "./context.ts";
import { completeFollowup, createFollowupRunner } from "./followups.ts";
import { markDependents } from "./pr-events.ts";
import { applyGoneSession } from "./session-state.ts";
import { TEST_WORKER_ID, makeMillDeps } from "./test-helpers.ts";

let db: Db;
let root: string;
let repo: string;
let ctx: MillDeps;
let retargets: string[];
let parent: StateJob;
let child: StateJob;

function run(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
}

function commit(cwd: string, file: string, text: string, message: string): string {
  writeFileSync(join(cwd, file), text);
  run(cwd, "add", file);
  run(cwd, "commit", "-qm", message);

  return run(cwd, "rev-parse", "HEAD");
}

async function addStackedJob(id: string, base: string): Promise<StateJob> {
  const worktreePath = join(root, id);

  run(repo, "worktree", "add", "-q", worktreePath, "-b", id, base);
  commit(worktreePath, `${id}.txt`, `${id}\n`, id);
  run(worktreePath, "push", "-q", "origin", id);

  const { key } = insertJob(db, {
    id,
    repoId: repo,
    repoPath: repo,
    targetKind: "prompt",
    branchName: id,
    worktreePath,
    runner: "rex",
    workerId: TEST_WORKER_ID,
    baseBranch: `origin/${base}`,
    prBaseBranch: base,
    prUrl: `https://github.com/org/repo/pull/${id}`,
    // These worktrees are made before the job, which openmill never does.
    createdAt: new Date(0),
    state: "done",
  });

  await ctx.state.refresh();

  return ctx.state.getJob(key) as StateJob;
}

function jobOf(key: number): Job {
  return getJob(db, key) as Job;
}

function remoteHead(branch: string): string {
  return run(join(root, "origin.git"), "rev-parse", `refs/heads/${branch}`);
}

// Rewrites the parent's only commit, so its earlier versions conflict with the new one.
function rewriteParent(text: string): string {
  writeFileSync(join(parent.worktreePath, "parent.txt"), text);
  run(parent.worktreePath, "commit", "-qam", "parent", "--amend");

  return run(parent.worktreePath, "rev-parse", "HEAD");
}

function pushParent(): void {
  run(parent.worktreePath, "push", "-q", "--force", "origin", "parent");
}

async function setRestack(restack: StateRestack): Promise<void> {
  updateJob(db, child.key, { restack });
  await ctx.state.refresh();
}

async function tick(duringRestack: () => void | Promise<void> = () => {}): Promise<void> {
  await ctx.state.refresh();

  const runner = createFollowupRunner(ctx, { get: () => DEFAULT_CONFIG });

  // run() reads each job's restack before its first await, so this lands before the fetch.
  runner.run();
  await duringRestack();
  await runner.close();
}

function childCommits(base: string): string[] {
  return run(repo, "log", "--format=%s", `${base}..${remoteHead("child")}`).split("\n");
}

beforeEach(async () => {
  db = openDb(":memory:");
  root = realpathSync(mkdtempSync(join(tmpdir(), "openmill-restack-")));
  repo = join(root, "repo");
  retargets = [];
  ctx = makeMillDeps({
    db,
    github: {
      editPrBase: async (_repo, _pr, base) => {
        retargets.push(base);
      },
    },
  });

  run(root, "init", "-q", "--bare", "origin.git");
  run(root, "init", "-q", "-b", "main", repo);
  run(repo, "config", "user.name", "t");
  run(repo, "config", "user.email", "t@t");
  run(repo, "remote", "add", "origin", join(root, "origin.git"));
  commit(repo, "init.txt", "init\n", "init");
  run(repo, "push", "-q", "origin", "main");
  parent = await addStackedJob("parent", "main");
  child = await addStackedJob("child", "parent");
});

afterEach(() => {
  db.close();
  rmSync(root, { recursive: true, force: true });
});

describe("restacking a child", () => {
  it("clears a restack the branch already satisfies without pushing or marking dependents", async () => {
    const grandchild = await addStackedJob("grandchild", "child");
    const before = remoteHead("child");

    await setRestack({ base: "parent", cut: "0".repeat(40), targetSha: "1".repeat(40) });
    await tick();

    expect(jobOf(child.key)).toMatchObject({ state: "done", restack: null, nextRun: null });
    expect(jobOf(grandchild.key).restack).toBeNull();
    expect(remoteHead("child")).toBe(before);
  });

  it("retargets the PR when the branch already contains the new base", async () => {
    await setRestack({ base: "main", cut: remoteHead("parent") });
    await tick();

    expect(jobOf(child.key)).toMatchObject({ prBaseBranch: "main", restack: null, nextRun: null });
    expect(retargets).toEqual(["main"]);
  });

  it("falls back to the base the branch already sits on when the cut was rewritten away", async () => {
    const staleCut = rewriteParent("second\n");

    commit(repo, "main.txt", "main\n", "main");
    run(repo, "push", "-q", "origin", "main");
    run(parent.worktreePath, "reset", "-q", "--hard", "origin/parent");

    const next = commit(parent.worktreePath, "parent.txt", "third\n", "parent 2");

    pushParent();
    await setRestack({ base: "parent", cut: staleCut, targetSha: next });
    await tick();

    expect(jobOf(child.key)).toMatchObject({ state: "done", restack: null, nextRun: null });
    expect(childCommits(next)).toEqual(["child"]);
  });

  it("leaves out old parent commits when the parent moved past the child before merging", async () => {
    const cut = commit(parent.worktreePath, "parent.txt", "reviewed\n", "parent 2");

    pushParent();

    const squashed = commit(repo, "parent.txt", "reviewed\n", "squashed parent");

    run(repo, "push", "-q", "origin", "main");
    await setRestack({ base: "main", cut });
    await tick();

    expect(jobOf(child.key)).toMatchObject({ state: "done", restack: null, nextRun: null });
    expect(childCommits(squashed)).toEqual(["child"]);
  });

  it("queues the agent with a cut from the branch's own history on a real conflict", async () => {
    const fork = remoteHead("parent");
    const cut = commit(parent.worktreePath, "child.txt", "theirs\n", "parent 2");

    pushParent();
    await setRestack({ base: "parent", cut: "0".repeat(40), targetSha: cut });
    await tick();

    expect(jobOf(child.key)).toMatchObject({
      state: "queued",
      nextRun: { kind: "restack", restack: { base: "parent", cut: fork, targetSha: cut } },
    });
  });
});

describe("a gated restack the user pushes", () => {
  it("retries a failed retarget without rebasing or running the agent again", async () => {
    const cut = remoteHead("parent");
    const startSha = remoteHead("child");
    const restack = { base: "main", cut };
    const target = commit(repo, "main.txt", "main\n", "main");
    const { editPrBase } = ctx.github;

    run(repo, "push", "-q", "origin", "main");
    updateJob(db, child.key, { state: "awaiting_push", threadId: "t-1", restack });
    insertRun(db, { jobKey: child.key, kind: "restack", gate: "closed", startSha, restack });
    await ctx.state.refresh();
    run(child.worktreePath, "rebase", "-q", "--onto", target, cut);
    run(child.worktreePath, "push", "-q", "--force", "origin", "child");

    const pushed = remoteHead("child");

    ctx.github.editPrBase = async () => {
      throw new Error("HTTP 502");
    };
    await applyGoneSession(ctx, child.key, "t-1");
    expect(jobOf(child.key)).toMatchObject({ state: "done", prBaseBranch: "parent", restack });

    ctx.github.editPrBase = editPrBase;
    updateJob(db, child.key, { threadId: null });
    await tick();

    expect(jobOf(child.key)).toMatchObject({
      state: "done",
      prBaseBranch: "main",
      restack: null,
      nextRun: null,
    });
    expect(retargets).toEqual(["main"]);
    expect(remoteHead("child")).toBe(pushed);
  });

  it("lands when the parent was rewritten both before the rebase and before the push", async () => {
    const grandchild = await addStackedJob("grandchild", "child");
    const cut = remoteHead("parent");
    const startSha = remoteHead("child");
    const restack = { base: "parent", cut, targetSha: rewriteParent("second\n") };
    const rebasedOnto = rewriteParent("third\n");

    run(child.worktreePath, "rebase", "-q", "--onto", rebasedOnto, cut);

    const targetSha = rewriteParent("fourth\n");

    pushParent();
    updateJob(db, child.key, {
      state: "awaiting_push",
      threadId: "t-1",
      restack: { ...restack, targetSha },
    });
    insertRun(db, { jobKey: child.key, kind: "restack", gate: "closed", startSha, restack });
    await ctx.state.refresh();
    run(child.worktreePath, "push", "-q", "--force", "origin", "child");
    await applyGoneSession(ctx, child.key, "t-1");

    expect(jobOf(child.key)).toMatchObject({
      state: "done",
      restack: { base: "parent", targetSha },
    });
    expect(jobOf(grandchild.key).restack).toEqual({
      base: "child",
      cut: startSha,
      targetSha: remoteHead("child"),
    });
  });
});

describe("a parent that moves twice", () => {
  it("keeps the child's original cut across overlapping updates", async () => {
    await markDependents(ctx, parent, { base: "parent", cut: "p1", targetSha: "p2" });
    await markDependents(ctx, parent, { base: "parent", cut: "p2", targetSha: "p3" });
    expect(jobOf(child.key).restack).toEqual({ base: "parent", cut: "p1", targetSha: "p3" });

    await markDependents(ctx, parent, { base: "main", cut: "p3" });
    expect(jobOf(child.key).restack).toEqual({ base: "main", cut: "p1" });
  });

  it("clears the restack when the rebase already landed on the newer parent", async () => {
    const p1 = remoteHead("parent");
    const p2 = rewriteParent("second\n");

    pushParent();
    await markDependents(ctx, parent, { base: "parent", cut: p1, targetSha: p2 });

    let p3 = "";

    await tick(async () => {
      p3 = rewriteParent("third\n");
      pushParent();
      await markDependents(ctx, parent, { base: "parent", cut: p2, targetSha: p3 });
    });

    expect(jobOf(child.key)).toMatchObject({ state: "done", restack: null, nextRun: null });
    expect(childCommits(p3)).toEqual(["child"]);
  });

  it("restacks again from the new fork point when the newer parent missed the rebase", async () => {
    const p1 = remoteHead("parent");
    const p2 = rewriteParent("second\n");

    pushParent();
    await markDependents(ctx, parent, { base: "parent", cut: p1, targetSha: p2 });

    const p3 = rewriteParent("third\n");

    await tick(async () => {
      await markDependents(ctx, parent, { base: "parent", cut: p2, targetSha: p3 });
    });
    expect(jobOf(child.key).restack).toEqual({ base: "parent", cut: p2, targetSha: p3 });

    pushParent();
    await tick();

    expect(jobOf(child.key)).toMatchObject({ state: "done", restack: null, nextRun: null });
    expect(childCommits(p3)).toEqual(["child"]);
  });

  it("restacks onto the parent's base when the parent merges mid-rebase", async () => {
    const p1 = remoteHead("parent");
    const p2 = rewriteParent("second\n");

    pushParent();
    await markDependents(ctx, parent, { base: "parent", cut: p1, targetSha: p2 });
    await tick(async () => {
      await markDependents(ctx, parent, { base: "main", cut: p2 });
    });
    expect(jobOf(child.key).restack).toEqual({ base: "main", cut: p2 });
    expect(retargets).toEqual([]);

    const squashed = commit(repo, "parent.txt", "second\n", "squashed parent");

    run(repo, "push", "-q", "origin", "main");
    await tick();

    expect(jobOf(child.key)).toMatchObject({ prBaseBranch: "main", restack: null, nextRun: null });
    expect(retargets).toEqual(["main"]);
    expect(childCommits(squashed)).toEqual(["child"]);
  });

  it("moves the cut to where the agent rebased when the parent merges during its run", async () => {
    const p1 = remoteHead("parent");
    const startSha = remoteHead("child");
    const p2 = rewriteParent("second\n");

    pushParent();
    run(child.worktreePath, "rebase", "-q", "--onto", p2, p1);
    run(child.worktreePath, "push", "-q", "--force", "origin", "child");
    await setRestack({ base: "main", cut: p1 });
    await completeFollowup(ctx, child.key, {
      kind: "restack",
      startSha,
      restack: { base: "parent", cut: p1, targetSha: p2 },
    } as StateRun);

    expect(jobOf(child.key).restack).toEqual({ base: "main", cut: p2 });
  });
});
