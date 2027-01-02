import {
  FINISHED_STATES,
  canTransition,
  runnerManagesWorktree,
  type ClaimLaunchResult,
  type DeleteJobResult,
  type JobState,
  type StateCreateRunRequest,
  type StateJob,
  type StatePatchJobRequest,
  type StatePatchRunRequest,
  type StateRun,
  type WorkerStateSnapshot,
} from "@openmill/core";
import {
  deleteJobs,
  findJob,
  getJob,
  getObservation,
  getRun,
  insertRun,
  latestRun,
  listDependencies,
  listJobs,
  listObservations,
  listRunsForJobs,
  setPendingAction,
  setPrTitle,
  setSessionLabel,
  updateJob,
  updateRun,
  type Db,
  type Job,
  type NewJob,
  type Queryable,
  type Run,
} from "@openmill/db";
import { StateApiError } from "./errors.ts";
import {
  liveStackParent,
  markDependents,
  recomputeRepoWaiting,
  repoGraph,
  serializeJob,
  serializeObservation,
  serializeRun,
} from "./graph.ts";

export function buildWorkerSnapshot(db: Queryable, workerId: string): WorkerStateSnapshot {
  const allJobs = listJobs(db);
  const allEdges = listDependencies(db);
  const byKey = new Map(allJobs.map((job) => [job.key, job]));
  const owned = allJobs.filter((job) => job.workerId === workerId);
  const includedKeys = new Set(owned.map((job) => job.key));
  const depsByJob = new Map<number, number[]>();

  for (const [jobKey, dependsOnKey] of allEdges) {
    const deps = depsByJob.get(jobKey);

    if (deps) {
      deps.push(dependsOnKey);
    } else {
      depsByJob.set(jobKey, [dependsOnKey]);
    }
  }

  const activeOwned = owned.filter((job) => !FINISHED_STATES.includes(job.state as JobState));
  const stack = activeOwned.map((job) => job.key);

  for (const job of activeOwned) {
    if (!job.prBaseBranch) {
      continue;
    }

    const stackedParents = allJobs.filter(
      (other) =>
        other.repoId === job.repoId &&
        other.key !== job.key &&
        other.branchName === job.prBaseBranch &&
        other.state !== "cancelled",
    );

    for (const stackedParent of stackedParents) {
      if (!includedKeys.has(stackedParent.key)) {
        includedKeys.add(stackedParent.key);
        stack.push(stackedParent.key);
      }
    }
  }

  while (stack.length > 0) {
    const currentKey = stack.pop() as number;

    for (const depKey of depsByJob.get(currentKey) ?? []) {
      if (!includedKeys.has(depKey) && byKey.has(depKey)) {
        includedKeys.add(depKey);
        stack.push(depKey);
      }
    }
  }

  const snapshotJobs = allJobs.filter((job) => includedKeys.has(job.key));
  const ownedKeys = owned.map((job) => job.key);
  const snapshotKeys = snapshotJobs.map((job) => job.key);
  const touchedRepos = new Set(owned.map((job) => job.repoId));
  const dependencies = allEdges.filter(([jobKey, depKey]) => {
    const job = byKey.get(jobKey);
    const dep = byKey.get(depKey);

    return (
      (job !== undefined && touchedRepos.has(job.repoId)) ||
      (dep !== undefined && touchedRepos.has(dep.repoId))
    );
  });

  return {
    jobs: snapshotJobs.map(serializeJob),
    runs: listRunsForJobs(db, ownedKeys).map(serializeRun),
    observations: listObservations(db, snapshotKeys).map(serializeObservation),
    dependencies,
  };
}

export function claimWorkerLaunch(db: Db, jobKey: number, workerId: string): ClaimLaunchResult {
  return db.transaction((tx) => {
    const job = getJob(tx, jobKey);

    if (!job) {
      throw new StateApiError(404, `no job with key ${jobKey}`);
    }

    if (job.workerId !== workerId) {
      throw new StateApiError(409, `job ${job.id} belongs to another worker`);
    }

    if (job.state !== "queued") {
      throw new StateApiError(409, `job ${job.id} is ${job.state}, not queued`);
    }

    if (job.pendingAction !== null) {
      throw new StateApiError(409, `job ${job.id} has pending action ${job.pendingAction}`);
    }

    const graph = repoGraph(tx, job.repoId);

    if (job.prUrl === null) {
      for (const depId of graph.get(job.id) ?? []) {
        const dep = findJob(tx, job.repoId, depId);

        if (!dep || dep.prUrl === null || dep.state === "closed" || dep.state === "cancelled") {
          throw new StateApiError(409, `job ${job.id} is waiting on dependency ${depId}`);
        }
      }
    }

    const next = job.nextRun;

    updateJob(tx, jobKey, {
      state: "running",
      blockedReason: null,
      pendingInputReason: null,
      waitReason: null,
      nextRun: null,
    });

    const run = insertRun(tx, {
      jobKey,
      agent: job.agent,
      model: job.model,
      effort: job.effort,
      kind: next?.kind ?? "feature",
      trigger: next?.trigger ?? null,
      gate: next?.gate ?? null,
      startSha: next?.startSha ?? null,
      restack: next?.restack ?? null,
      threadId: job.threadId,
    });

    recomputeRepoWaiting(tx, job.repoId);

    const updated = getJob(tx, jobKey) as Job;
    const parent = liveStackParent(graph, updated.id, (id) => findJob(tx, updated.repoId, id));
    const resumed = job.threadId !== null && !job.takeover && (next === null || next.resume);

    return {
      job: serializeJob(updated),
      run: serializeRun(run),
      stackParent: parent ? serializeJob(parent) : null,
      resumed,
    };
  });
}

export function patchWorkerJob(db: Db, jobKey: number, patch: StatePatchJobRequest): StateJob {
  return db.transaction((tx) => {
    const job = getJob(tx, jobKey);

    if (!job) {
      throw new StateApiError(404, `no job with key ${jobKey}`);
    }

    if (patch.workerId !== undefined && job.workerId !== patch.workerId) {
      throw new StateApiError(409, `job ${job.id} belongs to another worker`);
    }

    if (patch.from !== undefined && !patch.from.includes(job.state as JobState)) {
      throw new StateApiError(
        409,
        `job ${job.id} is ${job.state}, expected ${patch.from.join(" or ")}`,
      );
    }

    const { workerId: _workerId, from: _from, parentMoved, parentMerged, ...fields } = patch;
    const stateChanging = fields.state !== undefined && fields.state !== job.state;

    if (stateChanging && !canTransition(job.state as JobState, fields.state as JobState)) {
      throw new StateApiError(409, `cannot move ${job.id} from ${job.state} to ${fields.state}`);
    }

    const dbPatch: Partial<NewJob> = {};

    assignDefined(dbPatch, fields);

    if (job.state === "cancelled") {
      const onlyClearPendingAction =
        parentMoved === undefined &&
        parentMerged === undefined &&
        Object.keys(dbPatch).every((key) => key === "pendingAction") &&
        (dbPatch.pendingAction === undefined || dbPatch.pendingAction === null);

      // A cancelled launch may have created its checkout before the worker could attach.
      const recordCheckout =
        patch.workerId === job.workerId &&
        runnerManagesWorktree(job.runner) &&
        job.threadId === null &&
        patch.from?.length === 1 &&
        patch.from[0] === "cancelled" &&
        fields.worktreePath !== undefined &&
        Object.keys(dbPatch).length === 1 &&
        parentMoved === undefined &&
        parentMerged === undefined;

      if (!onlyClearPendingAction && !recordCheckout) {
        throw new StateApiError(409, `job ${job.id} is cancelled and cannot be modified`);
      }
    }

    if (stateChanging) {
      const nextState = fields.state as JobState;
      const dropsQuestion =
        job.state === "queued" || nextState === "failed" || FINISHED_STATES.includes(nextState);

      if (dropsQuestion && fields.pendingInputReason === undefined) {
        dbPatch.pendingInputReason = null;
      }

      if (fields.waitReason === undefined) {
        dbPatch.waitReason = null;
      }

      if (!FINISHED_STATES.includes(nextState) && fields.pendingAction === undefined) {
        dbPatch.pendingAction = null;
      }
    }

    applyJobPatch(tx, jobKey, dbPatch);

    const current = getJob(tx, jobKey) as Job;

    if (parentMoved) {
      markDependents(tx, current, {
        base: parentMoved.base ?? current.branchName,
        cut: parentMoved.cut,
        ...(parentMoved.targetSha !== undefined ? { targetSha: parentMoved.targetSha } : {}),
      });
    }

    if (parentMerged) {
      const base = parentMerged.base ?? current.prBaseBranch;

      if (base) {
        markDependents(tx, current, { base, cut: parentMerged.cut });
      }
    } else if (stateChanging && fields.state === "merged" && current.prBaseBranch) {
      const obs = getObservation(tx, jobKey);

      if (obs && obs.prUrl === current.prUrl && obs.headSha) {
        markDependents(tx, current, { base: current.prBaseBranch, cut: obs.headSha });
      }
    }

    recomputeRepoWaiting(tx, current.repoId);

    return serializeJob(getJob(tx, jobKey) as Job);
  });
}

export function createWorkerRun(
  db: Db,
  jobKey: number,
  input: StateCreateRunRequest,
): { job: StateJob; run: StateRun } {
  return db.transaction((tx) => {
    const job = getJob(tx, jobKey);

    if (!job) {
      throw new StateApiError(404, `no job with key ${jobKey}`);
    }

    if (job.workerId !== input.workerId) {
      throw new StateApiError(409, `job ${job.id} belongs to another worker`);
    }

    if (input.setState !== undefined) {
      if (job.state !== "failed" || !canTransition(job.state as JobState, input.setState)) {
        throw new StateApiError(
          409,
          `cannot move ${job.id} from ${job.state} to ${input.setState}`,
        );
      }

      const open = latestRun(tx, jobKey);

      if (open && open.endedAt === null) {
        throw new StateApiError(409, `job ${job.id} already has an open run`);
      }

      updateJob(tx, jobKey, {
        state: input.setState,
        blockedReason: null,
        waitReason: null,
        pendingAction: null,
      });
    }

    const run = insertRun(tx, {
      jobKey,
      agent: input.agent ?? null,
      model: input.model ?? null,
      effort: input.effort ?? null,
      kind: input.kind ?? "feature",
      trigger: input.trigger ?? null,
      gate: input.gate ?? null,
      startSha: input.startSha ?? null,
      restack: input.restack ?? null,
      threadId: input.threadId ?? null,
      runnerRunId: input.runnerRunId ?? null,
      ...(input.statusAt !== undefined
        ? { statusAt: input.statusAt === null ? null : new Date(input.statusAt) }
        : {}),
      ...(input.deliveredAt !== undefined
        ? { deliveredAt: input.deliveredAt === null ? null : new Date(input.deliveredAt) }
        : {}),
    });

    if (input.setState !== undefined) {
      recomputeRepoWaiting(tx, job.repoId);
    }

    return { job: serializeJob(getJob(tx, jobKey) as Job), run: serializeRun(run) };
  });
}

export function patchWorkerRun(db: Db, runId: number, patch: StatePatchRunRequest): StateRun {
  return db.transaction((tx) => {
    const existing = getRun(tx, runId);

    if (!existing) {
      throw new StateApiError(404, `no run with id ${runId}`);
    }

    updateRun(tx, runId, {
      ...(patch.threadId !== undefined ? { threadId: patch.threadId } : {}),
      ...(patch.runnerRunId !== undefined ? { runnerRunId: patch.runnerRunId } : {}),
      ...(patch.trigger !== undefined ? { trigger: patch.trigger } : {}),
      ...(patch.statusAt !== undefined
        ? { statusAt: patch.statusAt === null ? null : new Date(patch.statusAt) }
        : {}),
      ...(patch.deliveredAt !== undefined
        ? { deliveredAt: patch.deliveredAt === null ? null : new Date(patch.deliveredAt) }
        : {}),
      ...(patch.endedAt !== undefined
        ? { endedAt: patch.endedAt === null ? null : new Date(patch.endedAt) }
        : {}),
      ...(patch.result !== undefined ? { result: patch.result } : {}),
    });

    return serializeRun(getRun(tx, runId) as Run);
  });
}

export function deleteWorkerJob(
  db: Db,
  jobKey: number,
  workerId: string,
): { ok: true; result: DeleteJobResult } | { ok: false; conflict: string } {
  return db.transaction((tx) => {
    const job = getJob(tx, jobKey);

    if (!job) {
      throw new StateApiError(404, `no job with key ${jobKey}`);
    }

    if (job.workerId !== null && job.workerId !== workerId) {
      throw new StateApiError(409, `job ${job.id} belongs to another worker`);
    }

    if (!FINISHED_STATES.includes(job.state as JobState)) {
      throw new StateApiError(409, `job ${job.id} is ${job.state} and cannot be deleted`);
    }

    if (job.pendingAction === "cancel") {
      throw new StateApiError(409, `job ${job.id} still has a pending cancel interrupt`);
    }

    const activeDependent = listDependencies(tx)
      .filter(([, dependsOnKey]) => dependsOnKey === jobKey)
      .map(([dependentKey]) => getJob(tx, dependentKey))
      .find(
        (dependent) =>
          dependent !== undefined && !FINISHED_STATES.includes(dependent.state as JobState),
      );

    if (activeDependent) {
      setPendingAction(tx, jobKey, null);

      return {
        ok: false as const,
        conflict: `job ${job.id} cannot be deleted while ${activeDependent.id} still depends on it`,
      };
    }

    deleteJobs(tx, [jobKey]);
    recomputeRepoWaiting(tx, job.repoId);

    return { ok: true as const, result: { deleted: true as const, key: jobKey } };
  });
}

function applyJobPatch(tx: Queryable, jobKey: number, patch: Partial<NewJob>): void {
  const keys = Object.keys(patch);

  if (keys.length === 0) {
    return;
  }

  if (keys.every((key) => key === "prTitle" || key === "sessionLabel" || key === "pendingAction")) {
    if (patch.prTitle !== undefined && patch.prTitle !== null) {
      setPrTitle(tx, jobKey, patch.prTitle);
    } else if (patch.prTitle === null) {
      updateJob(tx, jobKey, { prTitle: null });
    }

    if (patch.sessionLabel !== undefined) {
      setSessionLabel(tx, jobKey, patch.sessionLabel);
    }

    if (patch.pendingAction !== undefined) {
      setPendingAction(tx, jobKey, patch.pendingAction);
    }

    return;
  }

  updateJob(tx, jobKey, patch);
}

function assignDefined(target: Partial<NewJob>, source: Record<string, unknown>): void {
  for (const [key, value] of Object.entries(source)) {
    if (value !== undefined) {
      (target as Record<string, unknown>)[key] = value;
    }
  }
}
