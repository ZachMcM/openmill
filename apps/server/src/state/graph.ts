import {
  FINISHED_STATES,
  canTransition,
  conflictReason,
  stackParent,
  stackedOn,
  treeParent,
  waitingUpdates,
  type JobState,
  type JobSummary,
  type PrState,
  type RunSummary,
  type SchedulableJob,
  type StateJob,
  type StateObservation,
  type StateRun,
} from "@openmill/core";
import {
  listDependencies,
  listJobs,
  updateJob,
  type Job,
  type PrObservationRow,
  type Queryable,
  type RestackRecord,
  type Run,
} from "@openmill/db";

export type JobLinks = Pick<JobSummary, "dependsOn" | "parentId">;

export function graphFor(
  repoJobs: readonly Job[],
  edges: ReadonlyArray<readonly [number, number]>,
): Map<string, string[]> {
  // Key strictly by repoJobs so edges from other repos with overlapping short IDs cannot leak in.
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

export function repoGraph(db: Queryable, repoId: string): Map<string, string[]> {
  const repoJobs = listJobs(db).filter((job) => job.repoId === repoId);

  return graphFor(repoJobs, listDependencies(db));
}

// A merged parent's branch is deleted, so stack on the nearest ancestor that still has one.
export function liveStackParent(
  graph: ReadonlyMap<string, readonly string[]>,
  id: string,
  lookup: (id: string) => Job | undefined,
): Job | undefined {
  const parentOf = (childId: string) => {
    const parentId = stackParent(graph, childId);

    return parentId ? lookup(parentId) : undefined;
  };
  let parent = parentOf(id);

  while (parent?.state === "merged") {
    parent = parentOf(parent.id);
  }

  return parent;
}

export function recomputeRepoWaiting(db: Queryable, repoId: string): void {
  const allJobs = listJobs(db);
  const repoJobs = allJobs.filter((job) => job.repoId === repoId);

  if (repoJobs.length === 0) {
    return;
  }

  const byId = new Map(repoJobs.map((job) => [job.id, job]));
  const edges = listDependencies(db);
  const graph = graphFor(repoJobs, edges);
  const byKey = new Map(allJobs.map((job) => [job.key, job]));
  const externalBlocks = new Map<string, string>();

  for (const [key, depKey] of edges) {
    const job = byKey.get(key);
    const dep = byKey.get(depKey);

    if (job?.repoId === repoId && dep?.repoId !== repoId && !externalBlocks.has(job.id)) {
      const label = dep ? `${dep.id} (${dep.repoId})` : `#${depKey}`;

      externalBlocks.set(job.id, `dependency ${label} is in another repo group`);
    }
  }

  const states = new Map<string, SchedulableJob>(
    repoJobs.map((job) => [
      job.id,
      {
        id: job.id,
        state: job.state as JobState,
        blockedReason: job.blockedReason,
        prUrl: job.prUrl,
      },
    ]),
  );

  for (const [id, update] of waitingUpdates(graph, states, externalBlocks)) {
    const job = byId.get(id);

    if (job) {
      updateJob(db, job.key, update);
    }
  }
}

export function markDependents(db: Queryable, parent: Job, restack: RestackRecord): void {
  for (const job of listJobs(db)) {
    if (!stackedOn(job, parent)) {
      continue;
    }

    // A child that hasn't restacked yet still forks from its first cut, not from intermediate heads.
    const nextRestack: RestackRecord = {
      ...restack,
      cut: job.restack?.cut ?? restack.cut,
    };

    if (
      job.state === "needs_input" &&
      job.pendingInputReason === null &&
      job.blockedReason === conflictReason(parent.branchName) &&
      canTransition("needs_input", "done")
    ) {
      updateJob(db, job.key, {
        restack: nextRestack,
        state: "done",
        blockedReason: null,
        waitReason: null,
      });
    } else {
      updateJob(db, job.key, { restack: nextRestack });
    }
  }
}

export function jobLinks(
  allJobs: readonly Job[],
  edges: ReadonlyArray<readonly [number, number]>,
  listed: readonly Job[],
): Map<number, JobLinks> {
  const listedKeys = new Set(listed.map((job) => job.key));
  const links = new Map<number, JobLinks>();

  for (const repoJobs of Map.groupBy(allJobs, (job) => job.repoId).values()) {
    const graph = graphFor(repoJobs, edges);
    const passedOver = new Set(
      repoJobs
        .filter(
          (job) => !listedKeys.has(job.key) && FINISHED_STATES.includes(job.state as JobState),
        )
        .map((job) => job.id),
    );

    for (const { key, id } of repoJobs) {
      links.set(key, {
        dependsOn: graph.get(id) ?? [],
        parentId: treeParent(graph, id, passedOver),
      });
    }
  }

  return links;
}

export function summarizeJob(
  job: Job,
  run: Run | undefined,
  { dependsOn, parentId }: JobLinks = { dependsOn: [], parentId: null },
): JobSummary {
  const runReason =
    job.state === "needs_input" || job.state === "failed" ? (run?.result?.reason ?? null) : null;

  return {
    id: job.id,
    repo: job.repoPath,
    repoId: job.repoId,
    state: job.state,
    reason: job.blockedReason ?? job.waitReason ?? runReason,
    runner: job.runner,
    workerId: job.workerId,
    workerName: job.workerName,
    pendingAction: job.pendingAction,
    threadId: job.threadId,
    sessionLabel: job.sessionLabel,
    threadLink: job.threadLink,
    prUrl: job.prUrl,
    prTitle: job.prTitle,
    dependsOn,
    parentId,
    updatedAt: job.updatedAt.getTime(),
  };
}

export function summarizeRun(run: Run): RunSummary {
  return {
    id: run.id,
    kind: run.kind,
    agent: run.agent,
    model: run.model,
    effort: run.effort,
    gate: run.gate,
    trigger: run.trigger,
    startedAt: run.startedAt.getTime(),
    deliveredAt: run.deliveredAt?.getTime() ?? null,
    endedAt: run.endedAt?.getTime() ?? null,
    result: run.result,
  };
}

export function serializeJob(job: Job): StateJob {
  return {
    ...job,
    state: job.state as JobState,
    createdAt: job.createdAt.getTime(),
    updatedAt: job.updatedAt.getTime(),
  };
}

export function serializeRun(run: Run): StateRun {
  return {
    ...run,
    statusAt: run.statusAt?.getTime() ?? null,
    deliveredAt: run.deliveredAt?.getTime() ?? null,
    startedAt: run.startedAt.getTime(),
    endedAt: run.endedAt?.getTime() ?? null,
  };
}

export function serializeObservation(row: PrObservationRow): StateObservation {
  return {
    ...row,
    state: row.state as PrState,
    polledAt: row.polledAt.getTime(),
  };
}
