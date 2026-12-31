import type { NeedsInputRequest, NeedsInputResult } from "@openmill/core";
import { getJob, listJobs, updateJob, type Job } from "@openmill/db";
import { ApiError, repoRoot } from "../http/validate.ts";
import { isTracked } from "../runner/session-watcher.ts";
import { gitDirs, samePath } from "../sys/git.ts";
import type { MillDeps } from "./context.ts";
import { sessionBusy } from "./lifecycle.ts";

// Only records the question. The job moves to needs_input when the agent's turn ends.
export async function requestInput(
  ctx: MillDeps,
  { cwd, reason }: NeedsInputRequest,
): Promise<NeedsInputResult> {
  const job = await jobAt(ctx, await repoRoot(cwd));

  // Without a turn to end, the question would hold up the job's follow-ups and never be asked.
  if (job.state !== "running" && !(await sessionBusy(ctx, job))) {
    throw new ApiError(409, `the agent of ${job.id} isn't running a turn`);
  }

  const current = getJob(ctx.db, job.key);

  if (!current || current.threadId !== job.threadId || !canAsk(ctx, current)) {
    throw new ApiError(409, `${job.id} changed while its question was being saved; try again`);
  }

  updateJob(ctx.db, job.key, {
    pendingInputReason: reason,
    ...(current.state === "needs_input" ? { blockedReason: null } : {}),
  });

  return { id: job.id };
}

function canAsk(ctx: MillDeps, job: Job): boolean {
  return ctx.runners[job.runner] !== undefined && (job.state === "running" || isTracked(job));
}

async function jobAt(ctx: MillDeps, worktree: string): Promise<Job> {
  const found: Job[] = [];

  for (const job of listJobs(ctx.db)) {
    if (samePath(job.worktreePath, worktree) && (await sameClone(job.repoPath, worktree))) {
      found.push(job);
    }
  }

  const [job, ...others] = found.filter((candidate) => canAsk(ctx, candidate));

  if (job && others.length === 0) {
    return job;
  }

  if (job) {
    const ids = [job, ...others].map(({ id }) => id).join(", ");

    throw new ApiError(409, `${worktree} belongs to several active jobs (${ids})`);
  }

  if (found.length > 0) {
    const states = found.map(({ id, state }) => `${id} is ${state}`).join(", ");

    throw new ApiError(409, `${worktree} has no active job (${states})`);
  }

  throw new ApiError(404, `${worktree} isn't the worktree of an openmill job`);
}

// Another clone can replace a worktree that was removed.
async function sameClone(repoPath: string, worktree: string): Promise<boolean> {
  try {
    const [repo, current] = await Promise.all([gitDirs(repoPath), gitDirs(worktree)]);

    return samePath(repo.gitCommonDir, current.gitCommonDir);
  } catch {
    return false;
  }
}
