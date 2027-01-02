import { RUNNER_LABELS, type CancelResult, type StateJob, type StateRun } from "@openmill/core";
import { ApiClientError } from "@openmill/server/client";
import type { MillDeps } from "../mill/context.ts";
import type { FollowupRunner } from "../mill/followups.ts";
import { removeWorktreeIfSafe } from "../mill/lifecycle.ts";
import { busy } from "../mill/turns.ts";
import { liveSession } from "../runner/types.ts";

const RECENT_OUTCOME_TTL_MS = 30_000;

export interface PruneCleanupOutcome {
  deleted: boolean;
  kept?: { id: string; worktree: string; reason: string };
}

export interface PendingActionHandler {
  processPending(): void;
  handleCancel(jobKey: number): Promise<CancelResult>;
  handlePrune(jobKey: number): Promise<PruneCleanupOutcome>;
  drain(): Promise<void>;
}

interface CachedOutcome<T> {
  value: T;
  at: number;
}

export function createPendingActionHandler(
  ctx: MillDeps,
  followups: Pick<FollowupRunner, "forget">,
): PendingActionHandler {
  const cancels = new Map<number, Promise<CancelResult>>();
  const prunes = new Map<number, Promise<PruneCleanupOutcome>>();
  const recentCancels = new Map<number, CachedOutcome<CancelResult>>();
  const recentPrunes = new Map<number, CachedOutcome<PruneCleanupOutcome>>();

  function pruneExpired<T>(map: Map<number, CachedOutcome<T>>): void {
    const cutoff = Date.now() - RECENT_OUTCOME_TTL_MS;

    for (const [key, entry] of map) {
      if (entry.at < cutoff) {
        map.delete(key);
      }
    }
  }

  function handleCancel(jobKey: number): Promise<CancelResult> {
    const existing = cancels.get(jobKey);

    if (existing) {
      return existing;
    }

    const job = ctx.state.getJob(jobKey);

    if (job?.pendingAction !== "cancel") {
      const cached = recentCancels.get(jobKey);

      if (cached && Date.now() - cached.at <= RECENT_OUTCOME_TTL_MS) {
        return Promise.resolve(cached.value);
      }

      return Promise.resolve({ state: "cancelled", stillRunning: false, interrupted: false });
    }

    const task = runCancel(ctx, job)
      .then((result) => {
        pruneExpired(recentCancels);
        recentCancels.set(jobKey, { value: result, at: Date.now() });

        return result;
      })
      .finally(() => {
        cancels.delete(jobKey);
      });

    cancels.set(jobKey, task);

    return task;
  }

  function handlePrune(jobKey: number): Promise<PruneCleanupOutcome> {
    const existing = prunes.get(jobKey);

    if (existing) {
      return existing;
    }

    const job = ctx.state.getJob(jobKey);

    if (job?.pendingAction !== "prune") {
      const cached = recentPrunes.get(jobKey);

      if (cached && Date.now() - cached.at <= RECENT_OUTCOME_TTL_MS) {
        return Promise.resolve(cached.value);
      }

      return Promise.resolve({ deleted: false });
    }

    const task = runPrune(ctx, followups, jobKey)
      .then((outcome) => {
        pruneExpired(recentPrunes);
        recentPrunes.set(jobKey, { value: outcome, at: Date.now() });

        return outcome;
      })
      .finally(() => {
        prunes.delete(jobKey);
      });

    prunes.set(jobKey, task);

    return task;
  }

  return {
    processPending() {
      for (const job of ctx.state.ownedJobs()) {
        if (job.pendingAction === "cancel") {
          void handleCancel(job.key).catch((error: unknown) =>
            ctx.log(`handling cancel for ${job.id} failed: ${String(error)}`),
          );
        } else if (job.pendingAction === "prune") {
          void handlePrune(job.key).catch((error: unknown) =>
            ctx.log(`handling prune for ${job.id} failed: ${String(error)}`),
          );
        }
      }
    },
    handleCancel,
    handlePrune,
    async drain() {
      await Promise.allSettled([...cancels.values(), ...prunes.values()]);
    },
  };
}

async function runCancel(ctx: MillDeps, job: StateJob): Promise<CancelResult> {
  if (job.workerId !== ctx.workerId) {
    return { state: "cancelled", stillRunning: false, interrupted: false };
  }

  const lookup = job.threadId
    ? await ctx.runners[job.runner]?.show(job.threadId).catch(() => undefined)
    : undefined;
  const session = liveSession(lookup);
  const run = ctx.state.latestRun(job.key);
  const interruptOutcome = await interruptSession(ctx, job, run, lookup === "gone");
  const interrupted = interruptOutcome === "interrupted";

  if (interruptOutcome !== "failed") {
    await clearPendingAction(ctx, job.key);
  }

  ctx.onSchedule();

  return {
    state: "cancelled",
    stillRunning: !interrupted && session !== undefined && busy(session),
    interrupted,
  };
}

async function runPrune(
  ctx: MillDeps,
  followups: Pick<FollowupRunner, "forget">,
  jobKey: number,
): Promise<PruneCleanupOutcome> {
  await ctx.launches.waitFor(jobKey);

  const job = ctx.state.getJob(jobKey);

  if (!job || job.workerId !== ctx.workerId || job.pendingAction !== "prune") {
    return { deleted: false };
  }

  // Historical jobs from retired runners (e.g. T3 Code) cannot have their session checked,
  // so keep the worktree and still delete the finished row.
  if (ctx.runners[job.runner] === undefined) {
    const reason = `its ${RUNNER_LABELS[job.runner]} runner isn't available`;

    ctx.log(`kept the worktree of ${job.id} at ${job.worktreePath}: ${reason}`);

    try {
      await ctx.state.deleteJob(job.key);
      followups.forget(job.key);
      ctx.onSchedule();

      return {
        deleted: true,
        kept: { id: job.id, worktree: job.worktreePath, reason },
      };
    } catch (error) {
      if (error instanceof ApiClientError && (error.status === 404 || error.status === 409)) {
        ctx.log(`pruning ${job.id} skipped: ${error.message}`);

        return { deleted: false };
      }

      throw error;
    }
  }

  const reason = await removeWorktreeIfSafe(ctx, job).catch((error: unknown) => String(error));

  if (!reason) {
    try {
      await ctx.state.deleteJob(job.key);
      followups.forget(job.key);
      ctx.onSchedule();

      return { deleted: true };
    } catch (error) {
      if (error instanceof ApiClientError && (error.status === 404 || error.status === 409)) {
        ctx.log(`pruning ${job.id} skipped: ${error.message}`);

        return { deleted: false };
      }

      throw error;
    }
  }

  ctx.log(`kept the worktree of ${job.id} at ${job.worktreePath}: ${reason}`);
  await clearPendingAction(ctx, job.key);

  return {
    deleted: false,
    kept: { id: job.id, worktree: job.worktreePath, reason },
  };
}

async function clearPendingAction(ctx: MillDeps, jobKey: number): Promise<void> {
  try {
    await ctx.state.patchJob(jobKey, { pendingAction: null });
  } catch (error) {
    if (error instanceof ApiClientError && (error.status === 404 || error.status === 409)) {
      return;
    }

    throw error;
  }
}

async function interruptSession(
  ctx: MillDeps,
  job: StateJob,
  run: StateRun | undefined,
  isGone: boolean,
): Promise<"none" | "interrupted" | "failed"> {
  const runner = ctx.runners[job.runner];

  if (!job.threadId || !runner?.interrupt) {
    return "none";
  }

  const target = {
    threadId: job.threadId,
    agent: run?.agent ?? job.agent,
    agentSessionId: job.agentSessionId,
  };

  try {
    // A turn can outlive the tab the user closed.
    if (isGone) {
      await runner.stopTurn?.(target);

      return "none";
    }

    await runner.interrupt(target);

    return "interrupted";
  } catch (error) {
    ctx.log(`interrupting ${job.id} failed: ${String(error)}`);

    return "failed";
  }
}
