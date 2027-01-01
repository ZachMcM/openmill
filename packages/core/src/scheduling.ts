import type { DependencyGraph } from "./graph.ts";
import { BLOCKING_STATES, type JobState } from "./states.ts";

export const FAST_LANE_BUDGET_PER_MINUTE = 600;

export function fastLaneInterval(requestsPerTick: number): number {
  return Math.max(1, (requestsPerTick * 60) / FAST_LANE_BUDGET_PER_MINUTE);
}

export interface StackedJob {
  key: number;
  repoId: string;
  branchName: string;
  prBaseBranch: string | null;
  state: string;
}

export function stackedOn(job: StackedJob, parent: StackedJob): boolean {
  return (
    job.repoId === parent.repoId &&
    job.key !== parent.key &&
    job.prBaseBranch === parent.branchName &&
    job.state !== "merged" &&
    job.state !== "cancelled"
  );
}

export interface SchedulableJob {
  id: string;
  state: JobState;
  blockedReason: string | null;
  prUrl: string | null;
}

function dependencySatisfied(job: SchedulableJob | undefined): boolean {
  return (
    job !== undefined && job.prUrl !== null && job.state !== "closed" && job.state !== "cancelled"
  );
}

export type WaitingState =
  | { state: "queued"; blockedReason: null }
  | { state: "blocked"; blockedReason: string };

function waitingState(
  graph: DependencyGraph,
  jobs: ReadonlyMap<string, SchedulableJob>,
  id: string,
  externalBlocks?: ReadonlyMap<string, string>,
): WaitingState {
  if (jobs.get(id)?.prUrl) {
    return { state: "queued", blockedReason: null };
  }

  for (const dep of graph.get(id) ?? []) {
    const job = jobs.get(dep);
    const state = job?.state;

    if (dependencySatisfied(job)) {
      continue;
    }

    if (state !== undefined && BLOCKING_STATES.includes(state)) {
      return { state: "blocked", blockedReason: `dependency ${dep} is ${state}` };
    }

    if (state === "blocked") {
      return { state: "blocked", blockedReason: `dependency ${dep} is blocked` };
    }
  }

  const externalReason = externalBlocks?.get(id);

  if (externalReason !== undefined) {
    return { state: "blocked", blockedReason: externalReason };
  }

  return { state: "queued", blockedReason: null };
}

export function waitingUpdates(
  graph: DependencyGraph,
  jobs: ReadonlyMap<string, SchedulableJob>,
  externalBlocks?: ReadonlyMap<string, string>,
): Map<string, WaitingState> {
  const current = new Map(jobs);
  const updates = new Map<string, WaitingState>();
  let changed = true;

  while (changed) {
    changed = false;

    for (const job of current.values()) {
      if (job.state !== "queued" && job.state !== "blocked") {
        continue;
      }

      const next = waitingState(graph, current, job.id, externalBlocks);

      if (next.state !== job.state || next.blockedReason !== job.blockedReason) {
        current.set(job.id, { ...job, ...next });
        updates.set(job.id, next);
        changed = true;
      }
    }
  }

  return updates;
}

function dependenciesSatisfied(
  graph: DependencyGraph,
  jobs: ReadonlyMap<string, SchedulableJob>,
  id: string,
): boolean {
  return (
    Boolean(jobs.get(id)?.prUrl) ||
    (graph.get(id) ?? []).every((dep) => dependencySatisfied(jobs.get(dep)))
  );
}

/**
 * Picks which jobs get the free slots. Jobs that already have a PR go first, but when there are at
 * least two slots, one is kept for new work so follow-ups can't take them all.
 */
export function prioritize<T extends Pick<SchedulableJob, "prUrl">>(
  jobs: readonly T[],
  slots: number,
): T[] {
  const limit = Math.max(0, slots);
  const prWork = jobs.filter((job) => job.prUrl !== null);
  const newWork = jobs.filter((job) => job.prUrl === null);
  const reserved = limit >= 2 && newWork.length > 0 ? 1 : 0;
  const first = prWork.slice(0, limit - reserved);

  return [...first, ...newWork, ...prWork.slice(first.length)].slice(0, limit);
}

export function jobsToStart(
  graph: DependencyGraph,
  jobs: ReadonlyMap<string, SchedulableJob>,
  slots: number,
): string[] {
  const eligible = [...jobs.values()].filter(
    (job) => job.state === "queued" && dependenciesSatisfied(graph, jobs, job.id),
  );

  return prioritize(eligible, slots).map((job) => job.id);
}
