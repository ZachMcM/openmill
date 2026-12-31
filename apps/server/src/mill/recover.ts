import { FINISHED_STATES, RUNNER_LABELS, prLabel, type JobState } from "@openmill/core";
import {
  backfillJobMetadata,
  findJob,
  getJob,
  latestRun,
  listDependencies,
  listJobs,
  listRuns,
  type Db,
  type Job,
  type Queryable,
  type Run,
} from "@openmill/db";
import { runnerFor } from "../runner/types.ts";
import { errorDetail } from "../sys/exec.ts";
import { resolveRepoId } from "../sys/git.ts";
import type { MillDeps } from "./context.ts";
import { fail } from "./lifecycle.ts";
import { attachSession } from "./session.ts";

// Handles a job that was still launching when the server stopped. The runner may have created the
// session without openmill saving it, and failing the job would leave that agent running.
export function recoverLaunch(ctx: MillDeps, job: Job, onSessionStarted: () => void): void {
  const run = latestRun(ctx.db, job.key);
  const { findSession } = runnerFor(ctx.runners, job);
  const label = RUNNER_LABELS[job.runner];
  const notStarted = `openmill stopped before ${label} started the thread`;

  if (!run?.deliveredAt || !findSession) {
    fail(ctx, job.key, run, notStarted);

    return;
  }

  const search = {
    repoPath: job.repoPath,
    worktreePath: job.worktreePath,
    jobId: job.id,
    prLabel: prLabel(job),
    callerSessionId: job.rexSessionId,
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
        onSessionStarted();
      }
    } catch (error) {
      giveUp(
        `openmill stopped while ${label} was starting the thread, and looking for it failed: ${errorDetail(error)}. Make sure no agent is still working on ${job.branchName} before you requeue`,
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

export async function backfillLegacyJobs(
  db: Db,
  workerId: string,
  workerName: string,
): Promise<void> {
  for (const job of listJobs(db)) {
    if (job.workerId === null) {
      backfillJobMetadata(db, job.key, {
        workerId,
        workerName: job.workerName ?? workerName,
      });
    }
  }

  const allJobs = listJobs(db);
  const activeKeys = new Set(
    allJobs.filter((job) => !FINISHED_STATES.includes(job.state as JobState)).map((job) => job.key),
  );
  const depsByJob = new Map<number, number[]>();

  for (const [jobKey, depKey] of listDependencies(db)) {
    const deps = depsByJob.get(jobKey);

    if (deps) {
      deps.push(depKey);
    } else {
      depsByJob.set(jobKey, [depKey]);
    }
  }

  const candidateKeys = new Set(activeKeys);
  const stack = [...activeKeys];

  while (stack.length > 0) {
    const current = stack.pop() as number;

    for (const depKey of depsByJob.get(current) ?? []) {
      if (!candidateKeys.has(depKey)) {
        candidateKeys.add(depKey);
        stack.push(depKey);
      }
    }
  }

  const candidates = allJobs.filter(
    (job) => candidateKeys.has(job.key) && job.repoId === job.repoPath,
  );

  if (candidates.length === 0) {
    return;
  }

  const canonicalByPath = new Map<string, string>();

  for (const repoPath of new Set(candidates.map((job) => job.repoPath))) {
    canonicalByPath.set(repoPath, await resolveRepoId(repoPath));
  }

  const upgrades = candidates
    .map((job) => ({ job, repoId: canonicalByPath.get(job.repoPath) ?? job.repoId }))
    .filter(({ job, repoId }) => repoId !== job.repoId);
  const targetCounts = new Map<string, number>();

  for (const { job, repoId } of upgrades) {
    const pair = `${repoId}\0${job.id}`;

    targetCounts.set(pair, (targetCounts.get(pair) ?? 0) + 1);
  }

  db.transaction((tx) => {
    for (const { job, repoId } of upgrades) {
      if ((targetCounts.get(`${repoId}\0${job.id}`) ?? 0) > 1) {
        continue;
      }

      const current = getJob(tx, job.key);

      if (!current || current.repoId !== current.repoPath || findJob(tx, repoId, current.id)) {
        continue;
      }

      backfillJobMetadata(tx, current.key, { repoId });
    }
  });
}
