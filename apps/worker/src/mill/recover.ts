import { RUNNER_LABELS, prLabel, type StateJob, type StateRun } from "@openmill/core";
import { runnerFor } from "../runner/types.ts";
import { errorDetail } from "../sys/exec.ts";
import { assertOwnsWorktree } from "../sys/git.ts";
import type { WorkerStateSync } from "../worker/state-sync.ts";
import type { MillDeps } from "./context.ts";
import { fail } from "./lifecycle.ts";
import { isCutOff, whenReachable } from "./reachable.ts";
import { attachSession } from "./session-attachment.ts";

// Handles a job that was still launching when the worker stopped. The runner may have created the
// session without openmill saving it, and failing the job would leave that agent running.
export function recoverLaunch(ctx: MillDeps, job: StateJob, onSessionStarted: () => void): void {
  const { findSession } = runnerFor(ctx.runners, job);
  const label = RUNNER_LABELS[job.runner];
  const notStarted = `openmill stopped before ${label} started the thread`;

  const recovered = ctx.launches.track(job.key, async () => {
    const current = ctx.state.getJob(job.key);

    if (!current || current.state !== "running" || current.threadId !== null) {
      return;
    }

    const run = ctx.state.latestRun(job.key);

    if (!run?.deliveredAt || !findSession) {
      await whenReachable(ctx, () => fail(ctx, job.key, run, notStarted));

      return;
    }

    const search = {
      repoPath: current.repoPath,
      worktreePath: current.worktreePath,
      jobId: current.id,
      prLabel: prLabel(current),
      callerSessionId: current.rexSessionId,
      ownedThreadIds: ownedThreadIds(ctx.state, run),
    };
    const giveUp = async (reason: string) => {
      const latest = ctx.state.getJob(job.key);

      if (
        latest?.state === "running" &&
        latest.threadId === null &&
        ctx.state.latestRun(job.key)?.id === run.id
      ) {
        await whenReachable(ctx, () => fail(ctx, job.key, run, reason));
        ctx.onSchedule();
      }
    };

    try {
      // The launch may have been about to fail because another job has the worktree. That job's
      // session would match the search.
      await assertOwnsWorktree(current.worktreePath, current);

      const found = await findSession(search);

      if (!found) {
        await giveUp(notStarted);
      } else if (await attachSession(ctx, current, run, found)) {
        onSessionStarted();
      }
    } catch (error) {
      if (isCutOff(ctx, error)) {
        return;
      }

      await giveUp(
        `openmill stopped while ${label} was starting the thread, and looking for it failed: ${errorDetail(error)}. Make sure no agent is still working on ${current.branchName} before you requeue`,
      );
    }
  });

  recovered.catch((error: unknown) => ctx.log(`recovering ${job.id} failed: ${String(error)}`));
}

// Includes the sessions of the job's earlier runs, which --force detaches from the job.
function ownedThreadIds(state: WorkerStateSync, launching: StateRun): Set<string> {
  const earlier = state.runsFor(launching.jobKey).filter((run) => run.id !== launching.id);

  return new Set(
    [...state.ownedJobs(), ...earlier].flatMap(({ threadId }) =>
      threadId === null ? [] : [threadId],
    ),
  );
}
