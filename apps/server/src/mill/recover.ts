import { existsSync } from "node:fs";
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

function isLegacyRepoId(job: Pick<Job, "repoId" | "repoPath">): boolean {
  return job.repoId === "" || job.repoId === job.repoPath;
}

function isActiveJob(job: Pick<Job, "state">): boolean {
  return !FINISHED_STATES.includes(job.state as JobState);
}

function legacyComponents(
  candidates: readonly Job[],
  edges: ReadonlyArray<readonly [number, number]>,
): Job[][] {
  const byKey = new Map(candidates.map((job) => [job.key, job]));
  const neighbors = new Map<number, number[]>(candidates.map((job) => [job.key, []]));

  for (const [jobKey, depKey] of edges) {
    if (byKey.has(jobKey) && byKey.has(depKey)) {
      neighbors.get(jobKey)?.push(depKey);
      neighbors.get(depKey)?.push(jobKey);
    }
  }

  // Keep PR stacks without explicit dependency edges in the same component so stackedOn stays intact.
  const byCheckoutAndBranch = Map.groupBy(
    candidates,
    (job) => `${job.repoPath}\0${job.branchName}`,
  );

  for (const job of candidates) {
    if (job.prBaseBranch === null || job.state === "merged" || job.state === "cancelled") {
      continue;
    }

    for (const parent of byCheckoutAndBranch.get(`${job.repoPath}\0${job.prBaseBranch}`) ?? []) {
      if (parent.key !== job.key) {
        neighbors.get(job.key)?.push(parent.key);
        neighbors.get(parent.key)?.push(job.key);
      }
    }
  }

  const visited = new Set<number>();
  const components: Job[][] = [];

  for (const job of candidates) {
    if (visited.has(job.key)) {
      continue;
    }

    const component: Job[] = [];
    const stack = [job.key];

    visited.add(job.key);

    while (stack.length > 0) {
      const key = stack.pop() as number;

      component.push(byKey.get(key) as Job);

      for (const next of neighbors.get(key) ?? []) {
        if (!visited.has(next)) {
          visited.add(next);
          stack.push(next);
        }
      }
    }

    components.push(component);
  }

  return components;
}

export async function backfillLegacyJobs(
  db: Db,
  workerId: string,
  workerName: string,
): Promise<void> {
  db.transaction((tx) => {
    for (const job of listJobs(tx)) {
      if (job.workerId === null) {
        backfillJobMetadata(tx, job.key, {
          workerId,
          workerName: job.workerName ?? workerName,
        });
      }

      // Repair empty repoIds from a downgrade back to their repoPath so no row stays in "".
      if (job.repoId === "" && !findJob(tx, job.repoPath, job.id)) {
        backfillJobMetadata(tx, job.key, { repoId: job.repoPath });
      }
    }
  });

  const candidates = listJobs(db).filter(isLegacyRepoId);

  if (candidates.length === 0) {
    return;
  }

  const canonicalByPath = new Map<string, string>();

  for (const repoPath of new Set(candidates.map((job) => job.repoPath))) {
    canonicalByPath.set(repoPath, existsSync(repoPath) ? await resolveRepoId(repoPath) : repoPath);
  }

  const targetOf = (job: Job) => canonicalByPath.get(job.repoPath) ?? job.repoPath;
  const components = legacyComponents(candidates, listDependencies(db));
  const activeComponents = components.filter((component) => component.some(isActiveJob));
  const finishedComponents = components.filter((component) => !component.some(isActiveJob));

  db.transaction((tx) => {
    for (const group of [activeComponents, finishedComponents]) {
      const targetCounts = new Map<string, number>();

      for (const job of group.flat()) {
        const target = targetOf(job);

        if (target !== job.repoId) {
          const pair = `${target}\0${job.id}`;

          targetCounts.set(pair, (targetCounts.get(pair) ?? 0) + 1);
        }
      }

      for (const component of group) {
        const updates: Array<{ key: number; repoId: string }> = [];
        let blocked = false;

        for (const job of component) {
          const current = getJob(tx, job.key);

          if (!current || !isLegacyRepoId(current)) {
            continue;
          }

          const target = targetOf(current);

          if (target === current.repoId) {
            continue;
          }

          if (
            (targetCounts.get(`${target}\0${current.id}`) ?? 0) > 1 ||
            findJob(tx, target, current.id)
          ) {
            blocked = true;
            break;
          }

          updates.push({ key: current.key, repoId: target });
        }

        if (blocked) {
          continue;
        }

        for (const { key, repoId } of updates) {
          backfillJobMetadata(tx, key, { repoId });
        }
      }
    }
  });
}
