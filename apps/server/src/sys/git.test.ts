import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { removalRisk } from "./git.ts";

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
});
