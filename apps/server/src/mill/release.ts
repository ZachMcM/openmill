import type { RunnerName } from "@openmill/core";
import type { Job } from "@openmill/db";
import type { ApiError } from "../http/validate.ts";
import { errorDetail } from "../sys/exec.ts";
import { findBranchWorktree, git, removalRisk, removeWorktree, withRepoLock } from "../sys/git.ts";
import type { MillDeps } from "./context.ts";
import { closeSession, sessionRisk } from "./lifecycle.ts";

export interface Requeue {
  job: Job;
  runner: RunnerName;
  conflict: (message: string) => ApiError;
}

type Released = ReadonlySet<string>;

function switchesRunner({ job, runner }: Requeue): boolean {
  return job.runner !== runner;
}

function needsRelease(ctx: MillDeps, requeue: Requeue): boolean {
  return (
    switchesRunner(requeue) ||
    ctx.launches.isLaunching(requeue.job.key) ||
    ctx.runners[requeue.job.runner]?.close !== undefined
  );
}

function releaseId({ job, runner }: Requeue): string {
  return `${job.key} ${runner} ${job.threadId}`;
}

// Stops old sessions and frees their branches so a re-queued job never shares its worktree with
// the agent it replaces. Checks every job before closing anything.
export async function releaseSessions(ctx: MillDeps, requeues: Requeue[]): Promise<Released> {
  const pending = requeues.filter((requeue) => needsRelease(ctx, requeue));

  for (const requeue of pending) {
    const reason = await releaseBlocker(ctx, requeue);

    if (reason) {
      throw requeue.conflict(reason);
    }
  }

  for (const requeue of pending) {
    const { job, conflict } = requeue;

    try {
      await closeSession(ctx, job);
    } catch (error) {
      throw conflict(`closing the old session of ${job.id} failed: ${errorDetail(error)}`);
    }

    if (switchesRunner(requeue)) {
      const reason = await freeBranch(job);

      if (reason) {
        throw conflict(reason);
      }
    }
  }

  return new Set(pending.map(releaseId));
}

// A follow-up can start, or the runner setting can change, while sessions are closing.
export function assertReleased(ctx: MillDeps, requeues: Requeue[], released: Released): void {
  for (const requeue of requeues) {
    const { job, conflict } = requeue;

    if (
      needsRelease(ctx, requeue) &&
      (ctx.launches.isLaunching(job.key) || !released.has(releaseId(requeue)))
    ) {
      throw conflict(`${job.id} changed while it was being re-queued; try again`);
    }
  }
}

async function releaseBlocker(ctx: MillDeps, requeue: Requeue): Promise<string | undefined> {
  const { job } = requeue;

  if (ctx.launches.isLaunching(job.key)) {
    return `${job.id} is still starting; try again in a moment`;
  }

  if (!switchesRunner(requeue)) {
    return undefined;
  }

  const runner = ctx.runners[job.runner];

  if (runner && !runner.close) {
    const risk = await sessionRisk(ctx, job);

    if (risk) {
      return `${job.id} can't move to another runner because ${risk}; stop it in ${runner.displayName} first`;
    }
  }

  return withRepoLock(job.repoPath, async () => (await branchHold(job)).reason);
}

async function branchHold(job: Job): Promise<{ holder?: string; reason?: string }> {
  const { repoPath, worktreePath, branchName } = job;

  await git(repoPath, ["worktree", "prune"]);

  const holder = await findBranchWorktree(repoPath, branchName);
  const risk = holder && (await removalRisk(repoPath, worktreePath, branchName, undefined));

  return {
    holder,
    reason: risk ? `${branchName} is still checked out at ${holder}: ${risk}` : undefined,
  };
}

function freeBranch(job: Job): Promise<string | undefined> {
  const { repoPath, worktreePath, branchName } = job;

  return withRepoLock(repoPath, async () => {
    const { holder, reason } = await branchHold(job);

    if (holder && !reason) {
      await removeWorktree(repoPath, worktreePath, branchName);
    }

    return reason;
  });
}
