import {
  SESSION_STATES,
  WATCHED_STATES,
  canTransition,
  cleanPrTitle,
  type JobState,
  type StateJob,
  type StateObservation,
  type StateSaveObservationRequest,
} from "@openmill/core";
import {
  getJob,
  getObservation,
  latestRun,
  saveObservation,
  setPrTitle,
  updateJob,
  updateRun,
  type Db,
  type Job,
  type Queryable,
} from "@openmill/db";
import { StateApiError } from "./errors.ts";
import {
  markDependents,
  recomputeRepoWaiting,
  serializeJob,
  serializeObservation,
} from "./graph.ts";

export function saveWorkerObservation(
  db: Db,
  jobKey: number,
  input: StateSaveObservationRequest,
): { job: StateJob; observation: StateObservation } {
  return db.transaction((tx) => {
    const job = getJob(tx, jobKey);

    if (!job) {
      throw new StateApiError(404, `no job with key ${jobKey}`);
    }

    const existingObs = getObservation(tx, jobKey);
    const isSiblingObserver =
      input.workerId !== undefined && job.workerId !== null && input.workerId !== job.workerId;
    const preserveOwnerDetails =
      isSiblingObserver && existingObs !== undefined && input.state === "OPEN";

    saveObservation(tx, {
      jobKey,
      prUrl: input.prUrl,
      polledAt: new Date(input.polledAt),
      state: input.state,
      headSha: preserveOwnerDetails ? existingObs.headSha : input.headSha,
      checks: preserveOwnerDetails ? existingObs.checks : input.checks,
      unresolvedThreads: preserveOwnerDetails
        ? existingObs.unresolvedThreads
        : (input.unresolvedThreads ?? []),
      heldThreads: preserveOwnerDetails ? existingObs.heldThreads : (input.heldThreads ?? []),
      latestReviewId: preserveOwnerDetails
        ? existingObs.latestReviewId
        : (input.latestReviewId ?? null),
      threadComments: preserveOwnerDetails
        ? existingObs.threadComments
        : (input.threadComments ?? {}),
      changesRequestedReviewId: preserveOwnerDetails
        ? existingObs.changesRequestedReviewId
        : (input.changesRequestedReviewId ?? null),
      readyNotifiedSha:
        input.readyNotifiedSha !== undefined
          ? input.readyNotifiedSha
          : (existingObs?.readyNotifiedSha ?? null),
      mergeable: input.mergeable !== undefined ? input.mergeable : (existingObs?.mergeable ?? null),
    });

    if (input.prTitle !== undefined) {
      const cleaned = cleanPrTitle(input.prTitle);

      if (cleaned !== job.prTitle) {
        setPrTitle(tx, jobKey, cleaned);
      }
    }

    applyObservationStateTransition(tx, job, input);

    return {
      job: serializeJob(getJob(tx, jobKey) as Job),
      observation: serializeObservation(getObservation(tx, jobKey)!),
    };
  });
}

function applyObservationStateTransition(
  tx: Queryable,
  job: Job,
  input: StateSaveObservationRequest,
): void {
  const currentState = job.state as JobState;

  if (!WATCHED_STATES.includes(currentState)) {
    return;
  }

  if (input.state === "MERGED" && canTransition(currentState, "merged")) {
    updateJob(tx, job.key, {
      state: "merged",
      prUrl: job.prUrl ?? input.prUrl,
      blockedReason: null,
      pendingInputReason: null,
      waitReason: null,
      nextRun: null,
    });
    endLiveRun(tx, job);

    const updated = getJob(tx, job.key) as Job;

    if (updated.prBaseBranch && input.headSha) {
      markDependents(tx, updated, { base: updated.prBaseBranch, cut: input.headSha });
    }

    recomputeRepoWaiting(tx, job.repoId);

    return;
  }

  if (
    input.state === "CLOSED" &&
    currentState !== "closed" &&
    canTransition(currentState, "closed")
  ) {
    updateJob(tx, job.key, {
      state: "closed",
      prUrl: job.prUrl ?? input.prUrl,
      blockedReason: null,
      pendingInputReason: null,
      waitReason: null,
      nextRun: null,
    });
    endLiveRun(tx, job);
    recomputeRepoWaiting(tx, job.repoId);

    return;
  }

  if (input.state === "OPEN" && currentState === "closed" && canTransition(currentState, "done")) {
    updateJob(tx, job.key, {
      state: "done",
      blockedReason: null,
      waitReason: null,
      nextRun: null,
      pendingAction: null,
    });
    recomputeRepoWaiting(tx, job.repoId);
  }
}

function endLiveRun(tx: Queryable, job: Job): void {
  if (!SESSION_STATES.includes(job.state as JobState)) {
    return;
  }

  const run = latestRun(tx, job.key);

  if (run && !run.endedAt) {
    updateRun(tx, run.id, { endedAt: new Date(), result: { status: "done" } });
  }
}
