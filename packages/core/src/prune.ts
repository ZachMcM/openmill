import { FINISHED_STATES, type JobState } from "./states.ts";

export interface PruneFilter {
  states?: readonly JobState[];
  before?: Date;
  repo?: string;
  repoPath?: string;
}

interface PrunableJob {
  key: number;
  state: string;
  repoId: string;
  updatedAt: Date;
}

export interface PruneSelection<T> {
  prune: T[];
  held: Array<{ job: T; dependents: T[] }>;
}

// A finished job is held back while an unfinished job still depends on it.
export function selectPrunable<T extends PrunableJob>(
  jobs: readonly T[],
  edges: ReadonlyArray<readonly [jobKey: number, dependsOnKey: number]>,
  { states = FINISHED_STATES, before, repo, repoPath }: PruneFilter,
): PruneSelection<T> {
  const byKey = new Map(jobs.map((job) => [job.key, job]));
  const selection: PruneSelection<T> = { prune: [], held: [] };

  for (const job of jobs) {
    if (
      !FINISHED_STATES.includes(job.state as JobState) ||
      !states.includes(job.state as JobState) ||
      (before && job.updatedAt.getTime() >= before.getTime()) ||
      (repo && job.repoId !== repo && (repoPath === undefined || job.repoId !== repoPath))
    ) {
      continue;
    }

    const dependents = edges
      .filter(([, dependsOnKey]) => dependsOnKey === job.key)
      .map(([jobKey]) => byKey.get(jobKey))
      .filter(
        (dependent): dependent is T =>
          dependent !== undefined && !FINISHED_STATES.includes(dependent.state as JobState),
      );

    if (dependents.length > 0) {
      selection.held.push({ job, dependents });
    } else {
      selection.prune.push(job);
    }
  }

  return selection;
}
