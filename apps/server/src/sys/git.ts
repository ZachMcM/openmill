import { existsSync, realpathSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { BranchState } from "@openmill/core";
import { exec } from "./exec.ts";

interface WorktreeInfo {
  path: string;
  branch: string | null;
}

const repoLocks = new Map<string, Promise<unknown>>();

// git locks .git/config and refs, so concurrent worktree adds in one repo fail.
export function withRepoLock<T>(repo: string, task: () => Promise<T>): Promise<T> {
  const next = (repoLocks.get(repo) ?? Promise.resolve())
    .catch(() => {})
    .then(task)
    .finally(() => {
      if (repoLocks.get(repo) === next) {
        repoLocks.delete(repo);
      }
    });

  repoLocks.set(repo, next);

  return next;
}

export async function git(cwd: string, args: string[]): Promise<string> {
  return (await exec("git", args, cwd)).trim();
}

export async function isAncestor(
  cwd: string,
  ancestor: string,
  descendant: string,
): Promise<boolean> {
  try {
    await exec("git", ["merge-base", "--is-ancestor", ancestor, descendant], cwd);

    return true;
  } catch (error) {
    if ((error as { code?: unknown }).code === 1) {
      return false;
    }

    throw error;
  }
}

export async function gitRoot(dir: string): Promise<string> {
  const stdout = await exec("git", ["rev-parse", "--show-toplevel"], dir);

  return resolve(stdout.trim());
}

function parseWorktreeList(stdout: string): WorktreeInfo[] {
  const entries: WorktreeInfo[] = [];
  let current: WorktreeInfo | undefined;

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();

    if (line === "") {
      if (current) {
        entries.push(current);
        current = undefined;
      }

      continue;
    }

    if (line.startsWith("worktree ")) {
      if (current) {
        entries.push(current);
      }

      current = { path: resolve(line.slice("worktree ".length)), branch: null };
    } else if (current && line.startsWith("branch refs/heads/")) {
      current.branch = line.slice("branch refs/heads/".length);
    }
  }

  if (current) {
    entries.push(current);
  }

  return entries;
}

async function listWorktrees(repo: string): Promise<WorktreeInfo[]> {
  return parseWorktreeList(await exec("git", ["worktree", "list", "--porcelain"], repo));
}

export async function findBranchWorktree(
  repo: string,
  branch: string,
): Promise<string | undefined> {
  const worktrees = await listWorktrees(repo);

  return worktrees.find((entry) => entry.branch === branch)?.path;
}

export async function currentBranch(dir: string): Promise<string | undefined> {
  try {
    const branch = await git(dir, ["symbolic-ref", "--quiet", "--short", "HEAD"]);

    return branch === "" ? undefined : branch;
  } catch {
    return undefined;
  }
}

export async function remoteOriginUrl(repo: string): Promise<string | undefined> {
  try {
    const url = await git(repo, ["remote", "get-url", "origin"]);

    return url === "" ? undefined : url;
  } catch {
    return undefined;
  }
}

export async function fetchDefaultBranch(repo: string): Promise<string> {
  await exec("git", ["fetch", "origin"], repo);

  const stdout = await exec("git", ["ls-remote", "--symref", "origin", "HEAD"], repo);
  const match = /^ref: refs\/heads\/(\S+)\s+HEAD/m.exec(stdout);

  if (!match?.[1]) {
    throw new Error("could not find the default branch of origin");
  }

  return match[1];
}

export async function branchExists(repo: string, branch: string): Promise<boolean> {
  try {
    await exec("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], repo);

    return true;
  } catch {
    return false;
  }
}

export async function remoteBranchExists(repo: string, branch: string): Promise<boolean> {
  try {
    await exec("git", ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${branch}`], repo);

    return true;
  } catch {
    return false;
  }
}

export async function listJobBranchIds(repo: string): Promise<string[]> {
  const prefix = "refs/heads/openmill/";
  const stdout = await git(repo, ["for-each-ref", "--format=%(refname)", prefix]);

  return stdout === "" ? [] : stdout.split("\n").map((ref) => ref.slice(prefix.length));
}

export async function ensureWorktree(
  repo: string,
  path: string,
  branch: string,
  start: string,
): Promise<void> {
  if (existsSync(path)) {
    return;
  }

  await mkdir(dirname(path), { recursive: true });
  await exec("git", ["worktree", "prune"], repo);

  if (await branchExists(repo, branch)) {
    const checkedOut = await findBranchWorktree(repo, branch);

    if (checkedOut) {
      throw new Error(
        `${branch} is checked out at ${checkedOut}; switch branches there so openmill can open a worktree for it`,
      );
    }

    await exec("git", ["worktree", "add", path, branch], repo);
  } else {
    await exec("git", ["worktree", "add", "--no-track", path, "-b", branch, start], repo);
  }

  await writeFile(setupMarker((await gitDirs(path)).gitDir), "");
}

// Exists from when openmill creates a worktree until its setup finishes, so a setup that failed or
// was cut short runs again. It's in the git dir to stay out of git status and go with the worktree.
export function setupMarker(gitDir: string): string {
  return join(gitDir, "openmill-setup-pending");
}

// Leaves an existing worktree alone, since it can hold work that was never committed.
export async function restoreWorktree(repo: string, path: string, branch: string): Promise<void> {
  if (existsSync(path)) {
    return;
  }

  if (!(await branchExists(repo, branch))) {
    await git(repo, ["fetch", "origin"]);
  }

  await ensureWorktree(repo, path, branch, `origin/${branch}`);
}

export function samePath(a: string, b: string): boolean {
  return canonicalPath(a) === canonicalPath(b);
}

function canonicalPath(path: string): string {
  const resolved = resolve(path);

  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

export async function removeWorktree(repo: string, path: string, branch: string): Promise<void> {
  if (!samePath(path, repo) && existsSync(path)) {
    await exec("git", ["worktree", "remove", "--force", path], repo);
  }

  if (await branchExists(repo, branch)) {
    await exec("git", ["branch", "-D", branch], repo);
  }
}

// Returns why removing the worktree and branch would lose work, or undefined when it's safe.
// Checks the worktree's actual HEAD too, since it may be detached or ahead of the named branch.
export async function removalRisk(
  repo: string,
  path: string,
  branch: string,
  pushedSha: string | undefined,
): Promise<string | undefined> {
  if (samePath(path, repo)) {
    return "the worktree is the main repository";
  }

  const checkedOut = await findBranchWorktree(repo, branch).catch(() => undefined);

  if (checkedOut && !samePath(checkedOut, path)) {
    return `${branch} is checked out in ${checkedOut}`;
  }

  const tips: string[] = [];

  if (existsSync(path)) {
    if (await isDirty(path)) {
      return "the worktree has uncommitted changes";
    }

    tips.push(await git(path, ["rev-parse", "HEAD"]));
  }

  if (await branchExists(repo, branch)) {
    tips.push(await git(repo, ["rev-parse", `refs/heads/${branch}`]));
  }

  const unpublished = [...new Set(tips)].filter((sha) => sha !== pushedSha);

  if (unpublished.length === 0) {
    return undefined;
  }

  const count = await git(repo, [
    "rev-list",
    "--count",
    ...unpublished,
    "--not",
    "--remotes=origin",
  ]);

  return count === "0" ? undefined : `${branch} or its worktree has ${count} commits not on origin`;
}

export async function fetchOriginHead(repoPath: string, branchName: string): Promise<string> {
  await git(repoPath, ["fetch", "origin"]);

  return git(repoPath, ["rev-parse", `origin/${branchName}`]);
}

export async function fetchBranch(job: {
  repoPath: string;
  worktreePath: string;
  branchName: string;
}): Promise<string> {
  const head = await fetchOriginHead(job.repoPath, job.branchName);

  await ensureWorktree(job.repoPath, job.worktreePath, job.branchName, `origin/${job.branchName}`);

  return head;
}

async function assertHasBranch(repo: string, path: string, branch: string): Promise<void> {
  const holder = await findBranchWorktree(repo, branch);

  if (!holder || !samePath(holder, path)) {
    throw new Error(`the worktree at ${path} isn't on ${branch}; check out ${branch} there first`);
  }
}

export async function openNewBranch(
  repo: string,
  path: string,
  branch: string,
  start: string,
): Promise<void> {
  await ensureWorktree(repo, path, branch, start);
  await assertHasBranch(repo, path, branch);
}

// Catches the worktree up with origin but keeps local work, so it fails when they conflict.
export async function openPublishedBranch(
  repo: string,
  path: string,
  branch: string,
): Promise<void> {
  await fetchBranch({ repoPath: repo, worktreePath: path, branchName: branch });
  await assertHasBranch(repo, path, branch);

  if ((await git(path, ["rev-list", "--count", `HEAD..origin/${branch}`])) === "0") {
    return;
  }

  const synced = await fastForward(path, branch);

  if ("problem" in synced) {
    throw new Error(`can't update ${path} to origin/${branch}: ${synced.problem}`);
  }
}

export async function gitDirs(worktree: string): Promise<{ gitDir: string; gitCommonDir: string }> {
  const [gitDir = "", gitCommonDir = ""] = (
    await git(worktree, ["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"])
  ).split("\n");

  return { gitDir, gitCommonDir };
}

function isInsideDir(parent: string, child: string): boolean {
  const rel = relative(canonicalPath(parent), canonicalPath(child));

  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

// Clears an openmill-owned temporary worktree or clean local ref so the runner can check out the branch.
export async function prepareBranchForNewThread(
  repo: string,
  branch: string,
  worktreesDir: string,
): Promise<void> {
  await fetchOriginHead(repo, branch);

  const checkedOut = await findBranchWorktree(repo, branch);

  if (checkedOut) {
    if (!isInsideDir(worktreesDir, checkedOut)) {
      throw new Error(
        `${branch} is checked out at ${checkedOut}; switch branches there so openmill can open a worktree for it`,
      );
    }

    const risk = await removalRisk(repo, checkedOut, branch, undefined);

    if (risk) {
      throw new Error(risk);
    }

    await removeWorktree(repo, checkedOut, branch);

    return;
  }

  if (await branchExists(repo, branch)) {
    const count = await git(repo, [
      "rev-list",
      "--count",
      `refs/heads/${branch}`,
      "--not",
      "--remotes=origin",
    ]);

    if (count !== "0") {
      throw new Error(`${branch} has ${count} local commits not on origin`);
    }

    await exec("git", ["branch", "-D", branch], repo);
  }
}

export async function fastForward(
  worktree: string,
  branch: string,
): Promise<{ head: string } | { problem: string }> {
  const remote = `origin/${branch}`;

  if (await isDirty(worktree)) {
    return { problem: "the worktree has uncommitted changes" };
  }

  const [ahead = 0, behind = 0] = (
    await git(worktree, ["rev-list", "--left-right", "--count", `HEAD...${remote}`])
  )
    .split(/\s+/)
    .map(Number);

  if (ahead > 0 && behind > 0) {
    return { problem: `the branch has diverged from ${remote}` };
  }

  await git(worktree, ["merge", "--ff-only", remote]);

  return { head: await git(worktree, ["rev-parse", "HEAD"]) };
}

async function isDirty(worktree: string): Promise<boolean> {
  return (await git(worktree, ["status", "--porcelain"])) !== "";
}

export async function branchState(
  worktree: string,
  branch: string,
  startSha: string | null,
): Promise<BranchState> {
  const [head, unpushed, dirty, rebaseDir] = await Promise.all([
    git(worktree, ["rev-parse", "HEAD"]),
    git(worktree, ["rev-list", "--count", `origin/${branch}..HEAD`]).catch(() => "1"),
    isDirty(worktree),
    git(worktree, ["rev-parse", "--git-path", "rebase-merge"]),
  ]);

  return {
    progressed: head !== startSha,
    unpushed: Number(unpushed) > 0,
    dirty: dirty || existsSync(resolve(worktree, rebaseDir)),
  };
}
