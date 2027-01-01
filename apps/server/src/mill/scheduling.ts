import {
  jobsToStart,
  prioritize,
  resolveRepoConfig,
  type Config,
  type SchedulableJob,
  type StateDependency,
  type StateJob,
} from "@openmill/core";
import type { MillDeps } from "./context.ts";

export function jobsToLaunch(ctx: MillDeps, config: Config): StateJob[] {
  const allJobs = ctx.state.jobs();
  const ownedJobs = ctx.state.ownedJobs();

  const allByRepo = Map.groupBy(allJobs, (job) => job.repoId);
  const ownedByRepo = Map.groupBy(ownedJobs, (job) => job.repoId);
  const edges = ctx.state.dependencies();
  const isBusy = (job: StateJob) => job.state === "running" || ctx.launches.isLaunching(job.key);
  const eligible: StateJob[] = [];

  for (const [repoId, repoOwned] of ownedByRepo) {
    const repoAll = allByRepo.get(repoId) ?? repoOwned;
    const graph = graphFor(repoAll, edges);
    const byId = new Map(repoAll.map((job) => [job.id, job]));
    const states = new Map<string, SchedulableJob>(
      repoAll.map((job) => [
        job.id,
        {
          id: job.id,
          state: job.state,
          blockedReason: job.blockedReason,
          prUrl: job.prUrl,
        },
      ]),
    );
    const eligibleOwned = jobsToStart(graph, states, Number.POSITIVE_INFINITY)
      .map((id) => byId.get(id))
      .filter(
        (job): job is StateJob =>
          job !== undefined &&
          job.workerId === ctx.workerId &&
          job.pendingAction === null &&
          !ctx.launches.isLaunching(job.key),
      );

    eligible.push(...eligibleOwned);
  }

  const candidates: StateJob[] = [];
  const busy = ownedJobs.filter(isBusy);
  const busyByPath = Map.groupBy(busy, (job) => job.repoPath);

  for (const [path, jobs] of Map.groupBy(eligible, (job) => job.repoPath)) {
    const slots = resolveRepoConfig(config, path).concurrency - (busyByPath.get(path)?.length ?? 0);

    candidates.push(...prioritize(jobs, slots));
  }

  const globalSlots = config.concurrency - busy.length;

  return prioritize(candidates, globalSlots);
}

export function graphFor(
  repoJobs: readonly Pick<StateJob, "key" | "id">[],
  edges: readonly StateDependency[],
): Map<string, string[]> {
  const byKey = new Map(repoJobs.map((job) => [job.key, job]));
  const graph = new Map<string, string[]>(repoJobs.map((job) => [job.id, []]));

  for (const [jobKey, dependsOnKey] of edges) {
    const job = byKey.get(jobKey);
    const dep = byKey.get(dependsOnKey);

    if (job && dep) {
      graph.get(job.id)?.push(dep.id);
    }
  }

  return graph;
}
