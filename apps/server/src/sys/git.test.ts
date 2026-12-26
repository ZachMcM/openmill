import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  branchExists,
  fetchBranch,
  findBranchWorktree,
  openNewBranch,
  openPublishedBranch,
  prepareBranchForNewThread,
  removalRisk,
  restoreWorktree,
} from "./git.ts";

function run(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function commit(cwd: string, name: string): string {
  writeFileSync(join(cwd, name), name);
  run(cwd, "add", name);
  run(cwd, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", name);

  return run(cwd, "rev-parse", "HEAD");
}

describe("removalRisk", () => {
  let root: string;
  let repo: string;
  let worktree: string;
  const branch = "openmill/job";

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "openmill-git-"));
    repo = join(root, "repo");
    worktree = join(root, "worktree");
    run(root, "init", "-q", "--bare", "origin.git");
    run(root, "init", "-q", "-b", "main", "repo");
    run(repo, "remote", "add", "origin", join(root, "origin.git"));
    commit(repo, "base");
    run(repo, "push", "-q", "origin", "main");
    run(repo, "worktree", "add", "-q", "-b", branch, worktree, "main");
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("allows removal when the branch and HEAD are published", async () => {
    commit(worktree, "work");
    run(worktree, "push", "-q", "origin", branch);

    expect(await removalRisk(repo, worktree, branch, undefined)).toBeUndefined();
  });

  it("flags local commits on a detached HEAD the branch doesn't point at", async () => {
    run(worktree, "checkout", "-q", "--detach");
    commit(worktree, "detached");

    expect(await removalRisk(repo, worktree, branch, undefined)).toMatch(/1 commits not on origin/);
  });

  it("flags a detached HEAD after the named branch is gone", async () => {
    run(worktree, "checkout", "-q", "--detach");
    commit(worktree, "detached");
    run(repo, "branch", "-D", branch);

    expect(await removalRisk(repo, worktree, branch, undefined)).toMatch(/1 commits not on origin/);
  });

  it("allows an unpublished HEAD that matches the merged PR head", async () => {
    const head = commit(worktree, "squashed");

    expect(await removalRisk(repo, worktree, branch, head)).toBeUndefined();
  });

  it("refuses to treat the main repo as a removable worktree or delete a branch checked out elsewhere", async () => {
    expect(await removalRisk(repo, repo, "main", undefined)).toMatch(/main repository/);
    expect(await removalRisk(repo, join(root, "other-wt"), branch, undefined)).toMatch(
      /checked out in/,
    );
  });

  it("finds the worktree a branch is checked out in", async () => {
    expect(realpathSync((await findBranchWorktree(repo, branch)) as string)).toBe(
      realpathSync(worktree),
    );
  });

  it("checks out a remote-only branch at origin/<branch> in fetchBranch", async () => {
    const remoteBranch = "feat/adopted";
    const remoteWt = join(root, "adopted-wt");

    run(repo, "checkout", "-q", "-b", remoteBranch);

    const tip = commit(repo, "adopted");

    run(repo, "push", "-q", "origin", remoteBranch);
    run(repo, "checkout", "-q", "main");
    run(repo, "branch", "-D", remoteBranch);
    commit(repo, "main-ahead");
    run(repo, "push", "-q", "origin", "main");

    const head = await fetchBranch({
      repoPath: repo,
      worktreePath: remoteWt,
      branchName: remoteBranch,
    });

    expect(head).toBe(tip);
    expect(run(remoteWt, "rev-parse", "HEAD")).toBe(tip);
  });

  it("prepares a clean local branch or openmill-owned worktree for a new T3 thread", async () => {
    const ownedDir = join(root, "openmill-worktrees");
    const ownedWt = join(ownedDir, "job");
    const adoptedBranch = "feat/clean";

    run(repo, "worktree", "add", "-q", "-b", adoptedBranch, ownedWt, "main");
    commit(ownedWt, "published");
    run(ownedWt, "push", "-q", "origin", adoptedBranch);

    await prepareBranchForNewThread(repo, adoptedBranch, ownedDir);
    expect(existsSync(ownedWt)).toBe(false);
    expect(await branchExists(repo, adoptedBranch)).toBe(false);

    // Refuses to touch a worktree outside openmill's worktrees directory.
    run(worktree, "push", "-q", "origin", branch);
    await expect(prepareBranchForNewThread(repo, branch, ownedDir)).rejects.toThrow(
      /checked out at/,
    );

    // Refuses to drop a local branch with unpushed commits.
    run(repo, "checkout", "-q", "-b", "feat/unpushed");
    commit(repo, "local-only");
    run(repo, "checkout", "-q", "main");
    run(repo, "push", "-q", "origin", "main:refs/heads/feat/unpushed");

    await expect(prepareBranchForNewThread(repo, "feat/unpushed", ownedDir)).rejects.toThrow(
      /1 local commits not on origin/,
    );
  });

  it("catches a published branch up with origin without losing local work", async () => {
    commit(worktree, "published");
    run(worktree, "push", "-q", "origin", branch);
    run(worktree, "reset", "-q", "--hard", "HEAD~1");

    await openPublishedBranch(repo, worktree, branch);
    expect(existsSync(join(worktree, "published"))).toBe(true);

    commit(worktree, "unpushed");
    writeFileSync(join(worktree, "draft"), "draft");
    await openPublishedBranch(repo, worktree, branch);
    expect(existsSync(join(worktree, "unpushed"))).toBe(true);

    run(worktree, "reset", "-q", "--hard", "HEAD~2");
    await expect(openPublishedBranch(repo, worktree, branch)).rejects.toThrow(
      /uncommitted changes/,
    );
    expect(existsSync(join(worktree, "draft"))).toBe(true);
  });

  it("restores a missing worktree with its unpushed commits and leaves an existing one alone", async () => {
    commit(worktree, "unpushed");
    writeFileSync(join(worktree, "draft"), "draft");
    await restoreWorktree(repo, worktree, branch);
    expect(existsSync(join(worktree, "draft"))).toBe(true);

    rmSync(worktree, { recursive: true });
    await restoreWorktree(repo, worktree, branch);
    expect(existsSync(join(worktree, "unpushed"))).toBe(true);
  });

  it("restores a worktree from origin when the local branch is gone too", async () => {
    commit(worktree, "published");
    run(worktree, "push", "-q", "origin", branch);
    run(repo, "worktree", "remove", worktree);
    run(repo, "branch", "-D", branch);
    run(repo, "update-ref", "-d", `refs/remotes/origin/${branch}`);

    await restoreWorktree(repo, worktree, branch);
    expect(existsSync(join(worktree, "published"))).toBe(true);
  });

  it("refuses to reuse a worktree that left the job's branch", async () => {
    await openNewBranch(repo, worktree, branch, "main");
    run(worktree, "checkout", "-q", "-b", "other");

    await expect(openNewBranch(repo, worktree, branch, "main")).rejects.toThrow(/isn't on/);
  });
});
