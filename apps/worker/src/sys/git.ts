import { existsSync, realpathSync } from "node:fs";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { canonicalRepoId, type BranchState, type StateJob } from "@openmill/core";
import { exec } from "./exec.ts";

interface WorktreeInfo {
  path: string;
  branch: string | null;
}

// Two servers can each have a job with the same ID, and so the same worktree path. Keys can match
// across servers too, so the creation time tells those jobs apart.
export type WorktreeOwner = Pick<StateJob, "key" | "createdAt">;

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

// HEAD is detached during a rebase, so git keeps the name of the branch being rebased in its git dir.
export async function checkedOutBranch(worktree: string): Promise<string | undefined> {
  const branch = await currentBranch(worktree);

  if (branch) {
    return branch;
  }

  const { gitDir } = await gitDirs(worktree);

  for (const state of ["rebase-merge", "rebase-apply"]) {
    const head = await readFile(join(gitDir, state, "head-name"), "utf8").catch(() => undefined);

    if (head) {
      return head.trim().replace(/^refs\/heads\//, "");
    }
  }

  return undefined;
}

export async function remoteOriginUrl(repo: string): Promise<string | undefined> {
  try {
    const url = await git(repo, ["remote", "get-url", "origin"]);

    return url === "" ? undefined : url;
  } catch {
    return undefined;
  }
}

export async function resolveRepoId(repoPath: string): Promise<string> {
  return canonicalRepoId(await remoteOriginUrl(repoPath), repoPath);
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
  owner: WorktreeOwner,
): Promise<void> {
  await assertOwnsWorktree(path, owner);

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

  const { gitDir } = await gitDirs(path);

  await writeFile(ownerMarker(gitDir), ownerId(owner));
  await writeFile(setupMarker(gitDir), "");
}

function ownerMarker(gitDir: string): string {
  return join(gitDir, "openmill-owner");
}

function ownerId({ key, createdAt }: WorktreeOwner): string {
  return `${key} ${createdAt}`;
}

// A worktree that doesn't exist is free for the job to create.
export async function ownsWorktree(path: string, owner: WorktreeOwner): Promise<boolean> {
  if (!existsSync(path)) {
    return true;
  }

  const { gitDir } = await gitDirs(path);
  const marker = ownerMarker(gitDir);

  if (existsSync(marker)) {
    return (await readFile(marker, "utf8")) === ownerId(owner);
  }

  // Older versions didn't record an owner. Git writes commondir only when it adds a worktree, which
  // openmill does after the job is created. A main repository doesn't have the file.
  const commonDir = join(gitDir, "commondir");

  return !existsSync(commonDir) || (await stat(commonDir)).mtimeMs >= owner.createdAt;
}

export async function assertOwnsWorktree(path: string, owner: WorktreeOwner): Promise<void> {
  if (!(await ownsWorktree(path, owner))) {
    throw new Error(
      `the worktree at ${path} belongs to another job, which may be on another server (see openmill server ls). Queue this one again with a different --id, or remove that worktree once nothing needs it`,
    );
  }
}

// Exists from when openmill creates a worktree until its setup finishes, so a setup that failed or
// was cut short runs again. It's in the git dir to stay out of git status and go with the worktree.
export function setupMarker(gitDir: string): string {
  return join(gitDir, "openmill-setup-pending");
}

// Leaves an existing worktree alone, since it can hold work that was never committed.
export async function restoreWorktree(
  repo: string,
  path: string,
  branch: string,
  owner: WorktreeOwner,
): Promise<void> {
  if (!existsSync(path) && !(await branchExists(repo, branch))) {
    await git(repo, ["fetch", "origin"]);
  }

  await ensureWorktree(repo, path, branch, `origin/${branch}`, owner);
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

export async function fetchBranch(
  job: WorktreeOwner & Pick<StateJob, "repoPath" | "worktreePath" | "branchName">,
): Promise<string> {
  const head = await fetchOriginHead(job.repoPath, job.branchName);

  await ensureWorktree(
    job.repoPath,
    job.worktreePath,
    job.branchName,
    `origin/${job.branchName}`,
    job,
  );

  return head;
}

function notOnBranch(path: string, branch: string): string {
  return `the worktree at ${path} isn't on ${branch}; check out ${branch} there first`;
}

async function assertHasBranch(repo: string, path: string, branch: string): Promise<void> {
  const holder = await findBranchWorktree(repo, branch);

  if (!holder || !samePath(holder, path)) {
    throw new Error(notOnBranch(path, branch));
  }
}

export async function openNewBranch(
  repo: string,
  path: string,
  branch: string,
  start: string,
  owner: WorktreeOwner,
): Promise<void> {
  await ensureWorktree(repo, path, branch, start, owner);
  await assertHasBranch(repo, path, branch);
}

// Catches the worktree up with origin but keeps local work, so it fails when they conflict.
export async function openPublishedBranch(
  repo: string,
  path: string,
  branch: string,
  owner: WorktreeOwner,
): Promise<void> {
  await fetchBranch({ ...owner, repoPath: repo, worktreePath: path, branchName: branch });
  await assertHasBranch(repo, path, branch);

  if ((await git(path, ["rev-list", "--count", `HEAD..origin/${branch}`])) === "0") {
    return;
  }

  const synced = await fastForward(path, branch);

  if ("problem" in synced) {
    throw new Error(`can't update ${path} to origin/${branch}: ${synced.problem}`);
  }
}

// Opens a worktree that holds another agent's unfinished work. That work stays exactly as it is, even
// if it's behind origin or in the middle of a rebase, because the next agent sorts it out.
export async function openStartedWorktree(
  repo: string,
  path: string,
  branch: string,
  owner: WorktreeOwner,
): Promise<void> {
  await assertOwnsWorktree(path, owner);

  if ((await checkedOutBranch(path)) !== branch) {
    throw new Error(notOnBranch(path, branch));
  }

  await git(repo, ["fetch", "origin"]).catch(() => {});
}

export async function gitDirs(worktree: string): Promise<{ gitDir: string; gitCommonDir: string }> {
  const [gitDir = "", gitCommonDir = ""] = (
    await git(worktree, ["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"])
  ).split("\n");

  return { gitDir, gitCommonDir };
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
