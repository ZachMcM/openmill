import { randomUUID } from "node:crypto";
import {
  PROTOCOL_VERSION,
  filterJobs,
  formatBatchJobError,
  type AddBatchResult,
  type AddResult,
  type AdoptResult,
  type ClaimLaunchResult,
  type DeleteJobResult,
  type JobDetail,
  type JobList,
  type JobState,
  type StateAddBatchRequest,
  type StateAddRequest,
  type StateAdoptRequest,
  type StateCancelResult,
  type StateCreateRunRequest,
  type StateJob,
  type StateJobListQuery,
  type StateJobQuery,
  type StateObservation,
  type StatePatchJobRequest,
  type StatePatchRunRequest,
  type StatePruneRequest,
  type StatePruneResult,
  type StateRun,
  type StateSaveObservationRequest,
  type StateServerStatus,
  type StateSuggestIdRequest,
  type WorkerStateSnapshot,
} from "@openmill/core";
import {
  findJobsById,
  getJob,
  latestRuns,
  listDependencies,
  listJobs,
  listRuns,
  type Db,
  type Job,
} from "@openmill/db";
import type { EventBus } from "../sys/events.ts";
import { cancelStateJob, pruneStateJobs, requeueStateJob } from "./actions.ts";
import { addStateJobs } from "./add.ts";
import { adoptStateJob } from "./adopt.ts";
import { StateApiError } from "./errors.ts";
import { recomputeRepoWaiting, jobLinks, summarizeJob, summarizeRun } from "./graph.ts";
import { suggestJobId } from "./job-id.ts";
import { saveWorkerObservation } from "./observations.ts";
import { WorkerPresenceTracker } from "./presence.ts";
import {
  buildWorkerSnapshot,
  claimWorkerLaunch,
  createWorkerRun,
  deleteWorkerJob,
  patchWorkerJob,
  patchWorkerRun,
} from "./worker-ops.ts";

export interface StateStoreOptions {
  db: Db;
  events: EventBus;
  presence?: WorkerPresenceTracker;
}

export class StateStore {
  readonly presence: WorkerPresenceTracker;
  private readonly db: Db;
  private readonly events: EventBus;
  private readonly serverId = randomUUID();
  private revision = 0;

  constructor({ db, events, presence = new WorkerPresenceTracker() }: StateStoreOptions) {
    this.db = db;
    this.events = events;
    this.presence = presence;

    // Reconcile persisted dependency states before workers receive their first snapshot.
    db.transaction((tx) => {
      const waiting = listJobs(tx).filter(
        (job) => job.state === "queued" || job.state === "blocked",
      );

      for (const repoId of new Set(waiting.map((job) => job.repoId))) {
        recomputeRepoWaiting(tx, repoId);
      }
    });
  }

  private bump(): number {
    this.revision += 1;
    this.events.emit();

    return this.revision;
  }

  status(version: string): StateServerStatus {
    const jobs = listJobs(this.db);

    return {
      version,
      protocolVersion: PROTOCOL_VERSION,
      pid: process.pid,
      running: jobs.filter((job) => job.state === "running").length,
      queued: jobs.filter((job) => job.state === "queued").length,
      workers: this.presence.list(jobs),
    };
  }

  suggestId({ repoId, repoPath, target, existingBranchIds = [] }: StateSuggestIdRequest): string {
    return suggestJobId(this.db, repoId, target, existingBranchIds, repoPath);
  }

  add(request: StateAddRequest): AddResult {
    const { workerId, workerName, existingBranchIds = [], ...job } = request;
    const [result] = addStateJobs(
      this.db,
      {
        workerId,
        workerName,
        existingBranchIdsByRepo: { [job.repoId]: existingBranchIds },
        jobs: [job],
      },
      (_index, _id, message) => message,
    );

    if (!result) {
      throw new Error("addStateJobs returned no result");
    }

    this.bump();

    const { id, action, runner, agent } = result;

    return { id, action, runner, agent };
  }

  addBatch(request: StateAddBatchRequest): AddBatchResult {
    const jobs = addStateJobs(this.db, request, formatBatchJobError);

    this.bump();

    return { jobs };
  }

  adopt(request: StateAdoptRequest): AdoptResult {
    const result = adoptStateJob(this.db, request);

    this.bump();

    return result;
  }

  list(query: StateJobListQuery): JobList {
    return this.view(query);
  }

  view({ since, state, repoId, repoPath, workerId, all }: StateJobListQuery): JobList {
    const allJobs = listJobs(this.db);
    const scopedJobs =
      workerId === undefined ? allJobs : allJobs.filter((job) => job.workerId === workerId);
    const { jobs, hidden } = filterJobs(scopedJobs, {
      since: since === undefined ? undefined : new Date(since),
      states: state === undefined ? undefined : [state].flat(),
      repo: repoId,
      repoPath,
      all: all === "true",
    });
    const runs = latestRuns(
      this.db,
      jobs.map((job) => job.key),
    );
    const links = jobLinks(allJobs, listDependencies(this.db), jobs);

    return {
      jobs: jobs.map((job) => summarizeJob(job, runs.get(job.key), links.get(job.key))),
      hidden,
    };
  }

  resolve(id: string, selector?: string | StateJobQuery): Job {
    const query: StateJobQuery =
      typeof selector === "string" ? { repoId: selector } : (selector ?? {});
    const matches = findJobsById(this.db, id);

    if (matches.length === 0) {
      throw new StateApiError(404, `no job with id ${id}`);
    }

    if (query.exact === "true" && query.repoId !== undefined) {
      const exact = matches.find((job) => job.repoId === query.repoId);

      if (!exact) {
        throw new StateApiError(404, `no job with id ${id} in ${query.repoId}`);
      }

      return exact;
    }

    if (matches.length === 1) {
      return matches[0] as Job;
    }

    let match: Job | undefined;

    if (query.repoPath !== undefined && query.repoId !== undefined) {
      const byCheckout = matches.filter((job) => job.repoPath === query.repoPath);

      match =
        byCheckout.length === 1
          ? byCheckout[0]
          : (byCheckout.length > 1 ? byCheckout : matches).find(
              (job) => job.repoId === query.repoId,
            );
    } else if (query.repoId !== undefined) {
      const byPath = matches.filter((job) => job.repoPath === query.repoId);

      match =
        matches.find((job) => job.repoId === query.repoId) ??
        (byPath.length === 1 ? byPath[0] : undefined);
    }

    if (!match) {
      const repos = matches.map((job) => job.repoId).join(", ");

      throw new StateApiError(
        409,
        `${id} exists in several repos (${repos}); run the command inside one or pass --repo`,
      );
    }

    return match;
  }

  show(job: Job): JobDetail {
    const runs = listRuns(this.db, job.key);
    const run = runs.at(-1);
    const current = getJob(this.db, job.key) ?? job;
    const allJobs = listJobs(this.db);
    const links = jobLinks(allJobs, listDependencies(this.db), allJobs);
    // The last run may have used another agent than the one a waiting job starts next.
    const started = current.state === "queued" || current.state === "blocked" ? undefined : run;

    return {
      ...summarizeJob(current, run, links.get(current.key)),
      targetKind: current.targetKind,
      targetRef: current.targetRef,
      interactive: current.interactive,
      branch: current.branchName,
      worktree: current.worktreePath,
      prBaseBranch: current.prBaseBranch,
      agent: started?.agent ?? current.agent,
      model: started?.model ?? current.model,
      effort: started?.effort ?? current.effort,
      lastResult: run?.result ?? null,
      runs: runs.map(summarizeRun),
    };
  }

  cancel(job: Job): StateCancelResult {
    const result = cancelStateJob(this.db, this.presence, job);

    this.bump();

    return result;
  }

  requeue(job: Job): JobState {
    const nextState = requeueStateJob(this.db, job);

    this.bump();

    return nextState;
  }

  prune(request: StatePruneRequest): StatePruneResult {
    const result = pruneStateJobs(this.db, request);

    if (!request.dryRun && (result.pruned.length > 0 || result.pendingCleanup.length > 0)) {
      this.bump();
    }

    return result;
  }

  workerSnapshot(workerId: string): WorkerStateSnapshot {
    return {
      serverId: this.serverId,
      revision: this.revision,
      ...buildWorkerSnapshot(this.db, workerId),
    };
  }

  claimLaunch(jobKey: number, workerId: string): ClaimLaunchResult {
    const result = claimWorkerLaunch(this.db, jobKey, workerId);
    const revision = this.bump();

    return { ...result, revision };
  }

  patchJob(jobKey: number, patch: StatePatchJobRequest): { job: StateJob; revision: number } {
    const job = patchWorkerJob(this.db, jobKey, patch);
    const revision = this.bump();

    return { job, revision };
  }

  createRun(
    jobKey: number,
    input: StateCreateRunRequest,
  ): { job: StateJob; run: StateRun; revision: number } {
    const result = createWorkerRun(this.db, jobKey, input);
    const revision = this.bump();

    return { ...result, revision };
  }

  patchRun(runId: number, patch: StatePatchRunRequest): { run: StateRun; revision: number } {
    const run = patchWorkerRun(this.db, runId, patch);
    const revision = this.bump();

    return { run, revision };
  }

  saveObservation(
    jobKey: number,
    input: StateSaveObservationRequest,
  ): { job: StateJob; observation: StateObservation; revision: number } {
    const result = saveWorkerObservation(this.db, jobKey, input);
    const revision = this.bump();

    return { ...result, revision };
  }

  deleteJob(jobKey: number, workerId: string): DeleteJobResult {
    const outcome = deleteWorkerJob(this.db, jobKey, workerId);
    const revision = this.bump();

    if (!outcome.ok) {
      throw new StateApiError(409, outcome.conflict);
    }

    return { ...outcome.result, revision };
  }
}
