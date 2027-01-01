import {
  REQUEUEABLE_STATES,
  RUNNER_LABELS,
  canTransition,
  isRunner,
  selectPrunable,
  type JobState,
  type StateCancelResult,
  type StatePruneRequest,
  type StatePruneResult,
  type StatePrunedJob,
} from "@openmill/core";
import {
  deleteJobs,
  getJob,
  latestRun,
  listDependencies,
  listJobs,
  setPendingAction,
  updateJob,
  updateRun,
  type Db,
  type Job,
  type NextRunRecord,
  type Run,
} from "@openmill/db";
import { StateApiError } from "./errors.ts";
import { recomputeRepoWaiting } from "./graph.ts";
import type { WorkerPresenceTracker } from "./presence.ts";

const CLEANED_STATES: readonly JobState[] = ["closed", "cancelled"];

export function cancelStateJob(
  db: Db,
  presence: WorkerPresenceTracker,
  job: Job,
): StateCancelResult {
  return db.transaction((tx) => {
    const current = getJob(tx, job.key);

    if (!current) {
      throw new StateApiError(404, `no job with id ${job.id}`);
    }

    if (!canTransition(current.state as JobState, "cancelled")) {
      throw new StateApiError(409, `${current.id} is ${current.state} and can't be cancelled`);
    }

    const pendingInterrupt = current.threadId !== null || current.state === "running";

    updateJob(tx, current.key, {
      state: "cancelled",
      blockedReason: null,
      pendingInputReason: null,
      waitReason: null,
      pendingAction: pendingInterrupt ? "cancel" : null,
    });

    const run = latestRun(tx, current.key);

    if (run && !run.endedAt) {
      updateRun(tx, run.id, {
        endedAt: new Date(),
        result: { status: "cancelled" },
      });
    }

    recomputeRepoWaiting(tx, current.repoId);

    return {
      state: "cancelled" as const,
      workerId: current.workerId,
      workerName: current.workerName,
      workerOnline: current.workerId !== null && presence.isOnline(current.workerId),
      pendingInterrupt,
    };
  });
}

export function requeueStateJob(db: Db, job: Job): JobState {
  return db.transaction((tx) => {
    const current = getJob(tx, job.key);
    const state = current?.state as JobState | undefined;

    if (!current || !state) {
      throw new StateApiError(404, `no job with id ${job.id}`);
    }

    if (state === "awaiting_push") {
      const where = current.sessionLabel ?? `openmill show ${current.id}`;

      throw new StateApiError(
        409,
        `${current.id} is waiting for a push, and openmill detects it automatically; push ${current.branchName} yourself, or ask the agent to push (${where})`,
      );
    }

    if (!REQUEUEABLE_STATES.includes(state)) {
      throw new StateApiError(
        409,
        `${current.id} is ${state}; only failed and needs_input jobs can be requeued`,
      );
    }

    if (state === "needs_input") {
      if (!current.prUrl) {
        const where = current.sessionLabel ?? `openmill show ${current.id}`;

        throw new StateApiError(
          409,
          current.threadId
            ? `${current.id} is waiting for an answer; reply in its ${RUNNER_LABELS[current.runner]} session (${where})`
            : `${current.id} has no open PR yet; open a PR for ${current.branchName} first`,
        );
      }

      updateJob(tx, current.key, {
        state: "done",
        blockedReason: null,
        pendingInputReason: null,
        waitReason: null,
        pendingAction: null,
      });
      recomputeRepoWaiting(tx, current.repoId);

      return "done" as const;
    }

    if (!isRunner(current.runner)) {
      throw new StateApiError(
        409,
        `${current.id} ran in ${RUNNER_LABELS[current.runner]}, which openmill no longer starts jobs in; add its target again with --id ${current.id} --force to start over`,
      );
    }

    const run = latestRun(tx, current.key);
    const nextRun = run && run.kind !== "feature" ? resumeOf(run) : null;

    updateJob(tx, current.key, {
      state: "queued",
      blockedReason: null,
      pendingInputReason: null,
      waitReason: null,
      pendingAction: null,
      nextRun,
    });
    recomputeRepoWaiting(tx, current.repoId);

    return "queued" as const;
  });
}

export function pruneStateJobs(
  db: Db,
  { states, before, repoId, dryRun = false }: StatePruneRequest,
): StatePruneResult {
  const filter = {
    states,
    before: before === undefined ? undefined : new Date(before),
    repo: repoId,
  };

  if (dryRun) {
    const { prune, held } = selectPrunable(listJobs(db), listDependencies(db), filter);
    const ready = prune.filter((job) => job.pendingAction !== "cancel");

    return {
      pruned: ready.map(prunedSummary),
      pendingCleanup: [],
      held: held.map(({ job, dependents }) => ({
        ...prunedSummary(job),
        dependents: dependents.map((dependent) => dependent.id),
      })),
      keptWorktrees: [],
    };
  }

  return db.transaction((tx) => {
    const { prune, held } = selectPrunable(listJobs(tx), listDependencies(tx), filter);
    const immediate: Job[] = [];
    const pendingCleanup: Job[] = [];

    for (const job of prune) {
      // Hold jobs whose owning worker has not yet acknowledged a cancel interrupt.
      if (job.pendingAction === "cancel") {
        continue;
      }

      if (
        CLEANED_STATES.includes(job.state as JobState) &&
        job.workerId !== null &&
        job.worktreePath !== ""
      ) {
        pendingCleanup.push(job);
      } else {
        immediate.push(job);
      }
    }

    deleteJobs(
      tx,
      immediate.map((job) => job.key),
    );

    for (const job of pendingCleanup) {
      setPendingAction(tx, job.key, "prune");
    }

    for (const affectedRepo of new Set([...immediate, ...pendingCleanup].map((j) => j.repoId))) {
      recomputeRepoWaiting(tx, affectedRepo);
    }

    return {
      pruned: immediate.map(prunedSummary),
      pendingCleanup: pendingCleanup.map(prunedSummary),
      held: held.map(({ job, dependents }) => ({
        ...prunedSummary(job),
        dependents: dependents.map((dependent) => dependent.id),
      })),
      keptWorktrees: [],
    };
  });
}

function prunedSummary(job: Job): StatePrunedJob {
  return {
    key: job.key,
    id: job.id,
    repo: job.repoPath,
    repoId: job.repoId,
    state: job.state,
    workerId: job.workerId,
    workerName: job.workerName,
  };
}

function resumeOf(run: Run): NextRunRecord {
  return {
    kind: run.kind as NextRunRecord["kind"],
    trigger: run.trigger,
    gate: run.gate,
    startSha: run.startSha,
    resume: true,
    ...(run.restack ? { restack: run.restack } : {}),
  };
}
