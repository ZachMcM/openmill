import { FINISHED_STATES, type JobState, type JobTarget } from "@openmill/core";
import { listJobs, type Job, type Queryable } from "@openmill/db";
import {
  derivedBase,
  randomFallbackId,
  resolveDerivedId,
  sameReusableTarget,
  targetRef,
} from "../sys/job-id.ts";

export { derivedBase, randomFallbackId, resolveDerivedId, sameReusableTarget, targetRef };

export function checkoutCollision(
  allJobs: readonly Job[],
  target: {
    repoPath: string;
    existingKey: number | undefined;
    branch: string;
    worktree: string;
  },
): string | undefined {
  for (const other of allJobs) {
    if (other.key === target.existingKey) {
      continue;
    }

    if (other.worktreePath === target.worktree) {
      return `worktree ${target.worktree} is already used by job ${other.id} (${other.state})`;
    }

    if (
      other.repoPath === target.repoPath &&
      other.branchName === target.branch &&
      !FINISHED_STATES.includes(other.state as JobState)
    ) {
      return `branch ${JSON.stringify(target.branch)} is already tracked by job ${other.id} (${other.state})`;
    }
  }

  return undefined;
}

export function competingCheckoutError(
  allJobs: readonly Job[],
  repoId: string,
  repoPath: string,
  id: string,
  dependsOn: readonly string[],
): string | undefined {
  const competing = allJobs.find(
    (other) => other.repoId !== repoId && other.repoPath === repoPath && other.id === id,
  );

  if (competing) {
    return `job ${id} already exists on ${repoPath} under ${competing.repoId} (${competing.state})`;
  }

  for (const depId of dependsOn) {
    const competingDep = allJobs.find(
      (other) => other.repoId !== repoId && other.repoPath === repoPath && other.id === depId,
    );

    if (competingDep) {
      return `dependency ${depId} also exists on ${repoPath} under ${competingDep.repoId} (${competingDep.state})`;
    }
  }

  return undefined;
}

export function jobsById(db: Queryable, repoId: string): Map<string, Job> {
  return new Map(
    listJobs(db)
      .filter((job) => job.repoId === repoId)
      .map((job) => [job.id, job]),
  );
}

export function suggestJobId(
  db: Queryable,
  repoId: string,
  target: JobTarget,
  existingBranchIds: readonly string[] = [],
  repoPath?: string,
): string {
  const allJobs = listJobs(db);
  const existing = new Map(
    allJobs.filter((job) => job.repoId === repoId).map((job) => [job.id, job]),
  );
  const checkoutIds =
    repoPath === undefined
      ? []
      : allJobs
          .filter((job) => job.repoPath === repoPath && job.repoId !== repoId)
          .map((job) => job.id);
  const taken = new Set([...existing.keys(), ...checkoutIds, ...existingBranchIds]);

  return resolveDerivedId(target, undefined, existing, taken);
}
