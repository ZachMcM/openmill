import {
  FINISHED_STATES,
  selectPrunable,
  type JobState,
  type PruneFilter,
  type PruneResult,
  type PrunedJob,
} from "@openmill/core";
import { deleteJobs, getJob, listDependencies, listJobs, type Job } from "@openmill/db";
import type { MillContext } from "./context.ts";
import type { FollowupRunner } from "./followups.ts";
import { removeWorktreeIfSafe } from "./lifecycle.ts";

const CLEANED_STATES: readonly JobState[] = ["closed", "cancelled"];

export async function pruneJobs(
  ctx: MillContext,
  followups: Pick<FollowupRunner, "forget">,
  filter: PruneFilter,
  dryRun: boolean,
): Promise<PruneResult> {
  const { db } = ctx;
  const { prune, held } = selectPrunable(listJobs(db), listDependencies(db), filter);
  const result: PruneResult = {
    pruned: prune.map(pruned),
    held: held.map(({ job, dependents }) => ({
      ...pruned(job),
      dependents: dependents.map((dependent) => dependent.id),
    })),
    keptWorktrees: [],
  };

  if (dryRun) {
    return result;
  }

  for (const job of prune) {
    if (!CLEANED_STATES.includes(job.state as JobState)) {
      continue;
    }

    const reason = await removeWorktreeIfSafe(ctx, job).catch((error: unknown) => String(error));

    if (reason) {
      result.keptWorktrees.push({ id: job.id, worktree: job.worktreePath, reason });
    }
  }

  const stillFinished = prune.filter((job) =>
    FINISHED_STATES.includes(getJob(db, job.key)?.state as JobState),
  );

  deleteJobs(
    db,
    stillFinished.map((job) => job.key),
  );

  for (const job of stillFinished) {
    followups.forget(job.key);
  }

  result.pruned = stillFinished.map(pruned);
  ctx.emitChange();

  return result;
}

function pruned(job: Job): PrunedJob {
  return { id: job.id, repo: job.repoPath, state: job.state };
}
