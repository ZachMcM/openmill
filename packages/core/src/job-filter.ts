import { FINISHED_STATES, type JobState } from "./states.ts";

export interface JobFilter {
  since?: Date;
  states?: readonly JobState[];
  repo?: string;
  repoPath?: string;
  all?: boolean;
}

interface FilterableJob {
  state: string;
  repoId: string;
  updatedAt: Date;
}

export function filterJobs<T extends FilterableJob>(
  jobs: readonly T[],
  { since, states, repo, repoPath, all }: JobFilter,
): { jobs: T[]; hidden: number } {
  const matching = jobs.filter(
    (job) =>
      (!since || job.updatedAt.getTime() >= since.getTime()) &&
      (!repo || job.repoId === repo || (repoPath !== undefined && job.repoId === repoPath)),
  );

  if (states) {
    return { jobs: matching.filter((job) => states.includes(job.state as JobState)), hidden: 0 };
  }

  if (all) {
    return { jobs: matching, hidden: 0 };
  }

  const shown = matching.filter((job) => !FINISHED_STATES.includes(job.state as JobState));

  return { jobs: shown, hidden: matching.length - shown.length };
}
