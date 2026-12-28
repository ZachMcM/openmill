import { prLabel } from "@openmill/core";
import { latestRun, listJobs, listRuns, type Job, type Queryable, type Run } from "@openmill/db";
import { runnerFor } from "../runner/types.ts";
import { errorDetail } from "../sys/exec.ts";
import type { MillDeps } from "./context.ts";
import { fail } from "./lifecycle.ts";
import { attachSession } from "./session.ts";

// Handles a job that was still launching when the server stopped. The runner may have created the
// session without openmill saving it, and failing the job would leave that agent running.
export function recoverLaunch(ctx: MillDeps, job: Job, onThreadStarted: () => void): void {
  const run = latestRun(ctx.db, job.key);
  const { displayName, findSession } = runnerFor(ctx.runners, job);
  const notStarted = `openmill stopped before ${displayName} started the thread`;

  if (!run?.deliveredAt || !findSession) {
    fail(ctx, job.key, run, notStarted);

    return;
  }

  const search = {
    repoPath: job.repoPath,
    worktreePath: job.worktreePath,
    branchName: job.branchName,
    jobId: job.id,
    prLabel: prLabel(job),
    callerSessionId: job.rexSessionId,
    launchedAt: run.deliveredAt,
    ownedThreadIds: ownedThreadIds(ctx.db, run),
  };
  const giveUp = (reason: string) => {
    if (latestRun(ctx.db, job.key)?.id === run.id) {
      fail(ctx, job.key, run, reason);
      ctx.onSchedule();
    }
  };

  void ctx.launches.track(job.key, async () => {
    try {
      const found = await findSession(search);

      if (!found) {
        giveUp(notStarted);
      } else if (attachSession(ctx, job, run, found)) {
        ctx.onChange();
        onThreadStarted();
      }
    } catch (error) {
      giveUp(
        `openmill stopped while ${displayName} was starting the thread, and looking for it failed: ${errorDetail(error)}. Make sure no agent is still working on ${job.branchName} before you requeue`,
      );
    }
  });
}

// Includes the sessions of the job's earlier runs, which --force detaches from the job.
function ownedThreadIds(db: Queryable, launching: Run): Set<string> {
  const earlier = listRuns(db, launching.jobKey).filter((run) => run.id !== launching.id);

  return new Set(
    [...listJobs(db), ...earlier].flatMap(({ threadId }) => (threadId === null ? [] : [threadId])),
  );
}
