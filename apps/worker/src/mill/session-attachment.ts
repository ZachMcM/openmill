import { existsSync } from "node:fs";
import { RUNNER_LABELS, type StateJob, type StateRun } from "@openmill/core";
import type { SessionReplacement, StartedSession } from "../runner/types.ts";
import { samePath } from "../sys/git.ts";
import type { MillDeps } from "./context.ts";
import { interactiveReadyReason } from "./finish-run.ts";
import { send } from "./lifecycle.ts";
import { whenReachable } from "./reachable.ts";

async function closeCancelledSession(
  ctx: MillDeps,
  job: StateJob,
  threadId: string,
): Promise<boolean> {
  try {
    await ctx.runners[job.runner]?.close?.(threadId);

    return true;
  } catch (error) {
    ctx.log(`closing cancelled launch session ${threadId} of ${job.id} failed: ${String(error)}`);

    return false;
  }
}

async function handleCancelledAttach(
  ctx: MillDeps,
  job: StateJob,
  threadId: string,
  worktreePath?: string | null,
): Promise<false> {
  const closed = await closeCancelledSession(ctx, job, threadId);

  const current = ctx.state.getJob(job.key);

  if (worktreePath && current?.threadId === null && current.worktreePath !== worktreePath) {
    await ctx.state.patchJob(job.key, { from: ["cancelled"], worktreePath });
  }

  if (closed && current?.pendingAction === "cancel") {
    await ctx.state.patchJob(job.key, { pendingAction: null }).catch(() => {});
  }

  return false;
}

function isCancelling(job: StateJob | undefined): boolean {
  return job?.state === "cancelled" || job?.pendingAction === "cancel";
}

// Saves a run's new session. Returns whether the job is still running it.
export function attachSession(
  ctx: MillDeps,
  job: StateJob,
  run: StateRun,
  started: StartedSession,
  retryMs?: number,
): Promise<boolean> {
  return whenReachable(ctx, () => tryAttachSession(ctx, job, run, started), retryMs);
}

async function tryAttachSession(
  ctx: MillDeps,
  job: StateJob,
  run: StateRun,
  { threadId, sessionLabel, turnId, threadLink, worktreePath }: StartedSession,
): Promise<boolean> {
  const before = ctx.state.getJob(job.key);

  if (
    job.takeover &&
    worktreePath &&
    existsSync(job.worktreePath) &&
    !samePath(job.worktreePath, worktreePath)
  ) {
    await ctx.runners[job.runner]?.close?.(threadId);
    throw new Error(`the runner must continue in the existing checkout at ${job.worktreePath}`);
  }

  if (isCancelling(before)) {
    return handleCancelledAttach(ctx, job, threadId, worktreePath);
  }

  if (!before || ctx.state.latestRun(job.key)?.id !== run.id) {
    return false;
  }

  await ctx.state.patchRun(run.id, { threadId, runnerRunId: turnId });

  let after: StateJob | undefined;

  if (before.threadId === null) {
    try {
      after = await ctx.state.patchJob(job.key, {
        threadId,
        sessionLabel: sessionLabel ?? null,
        threadLink,
        worktreePath: worktreePath ?? undefined,
      });
    } catch (error) {
      await ctx.state.refresh().catch(() => {});

      if (isCancelling(ctx.state.getJob(job.key))) {
        return handleCancelledAttach(ctx, job, threadId, worktreePath);
      }

      throw error;
    }
  }

  const latest = ctx.state.getJob(job.key);

  if (isCancelling(after) || isCancelling(latest)) {
    return handleCancelledAttach(ctx, job, threadId, worktreePath);
  }

  if (!latest || latest.state !== "running" || ctx.state.latestRun(job.key)?.id !== run.id) {
    return false;
  }

  if (job.interactive && run.kind === "feature") {
    send(ctx, "needs_input", job.key, interactiveReadyReason(RUNNER_LABELS[job.runner]));
  }

  return true;
}

// Only applies while the job is still on the session the runner replaced.
export async function saveReplacement(
  ctx: MillDeps,
  key: number,
  replacedThreadId: string,
  { threadId, sessionLabel, agentSessionId, turnId, threadLink, worktreePath }: SessionReplacement,
): Promise<void> {
  if (ctx.state.getJob(key)?.threadId !== replacedThreadId) {
    return;
  }

  const run = ctx.state.latestRun(key);

  // The job goes last, because a repeat after a lost connection stops once it has the new session.
  if (run && (threadId !== undefined || turnId !== undefined)) {
    await ctx.state.patchRun(run.id, { threadId, runnerRunId: turnId });
  }

  const patch = {
    threadId,
    agentSessionId,
    threadLink,
    worktreePath: worktreePath ?? undefined,
    sessionLabel: threadId === undefined ? sessionLabel : (sessionLabel ?? null),
  };

  if (Object.values(patch).some((value) => value !== undefined)) {
    await ctx.state.patchJob(key, patch);
  }
}
