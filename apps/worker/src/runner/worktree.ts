import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import {
  gitDirs,
  withRepoLock,
  openNewBranch,
  openPublishedBranch,
  openStartedWorktree,
  setupMarker,
} from "../sys/git.ts";
import type { StartSessionInput, WorktreeSetup } from "./types.ts";

const SETUP_TIMEOUT_MS = 5 * 60_000;
const CANCEL_POLL_MS = 1_000;

const LOGGED_OUTPUT_LENGTH = 4_000;
const REPORTED_OUTPUT_LENGTH = 500;

export interface SetupInput extends WorktreeSetup {
  repoPath: string;
  worktreePath: string;
  branchName: string;
  jobId: string;
  isCurrent: () => boolean;
}

export interface SetupOptions {
  log: (message: string) => void;
  shutdown?: AbortSignal;
  timeoutMs?: number;
}

export async function prepareSessionWorktree(input: StartSessionInput, options: SetupOptions) {
  const dirs = await withRepoLock(input.repoPath, async () => {
    if (!input.isCurrent()) {
      return undefined;
    }

    await prepareWorktree(input);

    return gitDirs(input.worktreePath);
  });

  return dirs && (await setUpWorktree(input, dirs.gitDir, options)) ? dirs : undefined;
}

function prepareWorktree({
  repoPath,
  worktreePath,
  branchName,
  baseBranch,
  existingBranch,
  takeover,
  owner,
}: StartSessionInput): Promise<void> {
  if (takeover && existsSync(worktreePath)) {
    return openStartedWorktree(repoPath, worktreePath, branchName, owner);
  }

  return existingBranch
    ? openPublishedBranch(repoPath, worktreePath, branchName, owner)
    : openNewBranch(repoPath, worktreePath, branchName, baseBranch, owner);
}

// Runs the setup command unless it already finished in this worktree. Run it without the repo lock,
// since an install can take minutes. Resolves to false when isCurrent turns false first.
export async function setUpWorktree(
  input: SetupInput,
  gitDir: string,
  options: SetupOptions,
): Promise<boolean> {
  const { worktreeSetup, onWorktreeSetup, isCurrent } = input;
  const marker = setupMarker(gitDir);

  if (!isCurrent()) {
    return false;
  }

  if (!existsSync(marker)) {
    return true;
  }

  if (worktreeSetup) {
    if (!(await runSetup(worktreeSetup, input, options)) || !isCurrent()) {
      return false;
    }

    await onWorktreeSetup?.();
  }

  await rm(marker, { force: true });

  return true;
}

// Resolves to false when the command didn't succeed but isCurrent turned false, so nobody cares.
async function runSetup(
  command: string,
  { repoPath, worktreePath, branchName, jobId, isCurrent }: SetupInput,
  { log, shutdown, timeoutMs = SETUP_TIMEOUT_MS }: SetupOptions,
): Promise<boolean> {
  // Leads its own process group, so stopping it also stops what the shell started.
  const child = spawn("sh", ["-c", command], {
    cwd: worktreePath,
    detached: true,
    env: {
      ...process.env,
      OPENMILL_REPO_PATH: repoPath,
      OPENMILL_WORKTREE_PATH: worktreePath,
      OPENMILL_BRANCH: branchName,
      OPENMILL_JOB_ID: jobId,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  let stopReason: string | undefined;

  const stop = (reason: string) => {
    stopReason ??= reason;

    try {
      process.kill(-(child.pid as number), "SIGKILL");
    } catch {
      // The group already exited.
    }

    // A process that left the group could hold these open forever.
    child.stdout.destroy();
    child.stderr.destroy();
  };
  const onShutdown = () => stop("was stopped because the openmill server is stopping");

  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding("utf8").on("data", (chunk: string) => {
      output = (output + chunk).slice(-LOGGED_OUTPUT_LENGTH);
    });
  }

  const timeout = setTimeout(() => stop(`timed out after ${timeoutMs / 1_000} seconds`), timeoutMs);
  const cancelCheck = setInterval(() => {
    if (!isCurrent()) {
      stop("was stopped because the job no longer needs it");
    }
  }, CANCEL_POLL_MS);

  shutdown?.addEventListener("abort", onShutdown);

  try {
    const result = await new Promise<string | undefined>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code, signal) => {
        resolve(
          code === 0 ? undefined : signal ? `was killed by ${signal}` : `exited with ${code}`,
        );
      });

      if (shutdown?.aborted) {
        onShutdown();
      }
    });
    const problem = stopReason ?? result;

    if (!problem) {
      return true;
    }

    if (!isCurrent()) {
      return false;
    }

    const detail = output.trim();

    log(
      `rex_worktree_setup of ${jobId} ${problem} in ${worktreePath}:\n${detail || "(no output)"}`,
    );

    throw new Error(
      `rex_worktree_setup ${problem}${detail ? `: ${detail.slice(-REPORTED_OUTPUT_LENGTH)}` : ""}\nTo change the command, run openmill config set rex_worktree_setup --repo ${repoPath}. Then retry ${jobId}. ~/.openmill/worker.log has more of the output`,
    );
  } finally {
    clearTimeout(timeout);
    clearInterval(cancelCheck);
    shutdown?.removeEventListener("abort", onShutdown);
  }
}
