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
  type StateJob,
  type StateJobListQuery,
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
import { jobLinks, summarizeJob, summarizeRun } from "./graph.ts";
import { suggestJobId } from "./job-id.ts";
import { saveWorkerObservation } from "./observations.ts";
import { WorkerPresenceTracker } from "./presence.ts";
import {
  buildWorkerSnapshot,
  claimWorkerLaunch,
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

  constructor({ db, events, presence = new WorkerPresenceTracker() }: StateStoreOptions) {
    this.db = db;
    this.events = events;
    this.presence = presence;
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

  suggestId({ repoId, target, existingBranchIds = [] }: StateSuggestIdRequest): string {
    return suggestJobId(this.db, repoId, target, existingBranchIds);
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

    this.events.emit();

    const { id, action, runner, agent } = result;

    return { id, action, runner, agent };
  }

  addBatch(request: StateAddBatchRequest): AddBatchResult {
    const jobs = addStateJobs(this.db, request, formatBatchJobError);

    this.events.emit();

    return { jobs };
  }

  adopt(request: StateAdoptRequest): AdoptResult {
    const result = adoptStateJob(this.db, request);

    this.events.emit();

    return result;
  }

  list(query: StateJobListQuery): JobList {
    return this.view(query);
  }

  view({ since, state, repoId, workerId, all }: StateJobListQuery): JobList {
    const allJobs = listJobs(this.db);
    const scopedJobs =
      workerId === undefined ? allJobs : allJobs.filter((job) => job.workerId === workerId);
    const { jobs, hidden } = filterJobs(scopedJobs, {
      since: since === undefined ? undefined : new Date(since),
      states: state === undefined ? undefined : [state].flat(),
      repo: repoId,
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

  resolve(id: string, repoId?: string): Job {
    const matches = findJobsById(this.db, id);

    if (matches.length === 0) {
      throw new StateApiError(404, `no job with id ${id}`);
    }

    if (matches.length === 1) {
      return matches[0] as Job;
    }

    const match = repoId !== undefined ? matches.find((job) => job.repoId === repoId) : undefined;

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

    return {
      ...summarizeJob(current, run, links.get(current.key)),
      targetKind: current.targetKind,
      targetRef: current.targetRef,
      interactive: current.interactive,
      branch: current.branchName,
      worktree: current.worktreePath,
      prBaseBranch: current.prBaseBranch,
      agent: run?.agent ?? current.agent,
      model: run?.model ?? current.model,
      effort: run?.effort ?? current.effort,
      lastResult: run?.result ?? null,
      runs: runs.map(summarizeRun),
    };
  }

  cancel(job: Job): StateCancelResult {
    const result = cancelStateJob(this.db, this.presence, job);

    this.events.emit();

    return result;
  }

  requeue(job: Job): JobState {
    const nextState = requeueStateJob(this.db, job);

    this.events.emit();

    return nextState;
  }

  prune(request: StatePruneRequest): StatePruneResult {
    const result = pruneStateJobs(this.db, request);

    if (!request.dryRun && (result.pruned.length > 0 || result.pendingCleanup.length > 0)) {
      this.events.emit();
    }

    return result;
  }

  workerSnapshot(workerId: string): WorkerStateSnapshot {
    return buildWorkerSnapshot(this.db, workerId);
  }

  claimLaunch(jobKey: number, workerId: string): ClaimLaunchResult {
    const result = claimWorkerLaunch(this.db, jobKey, workerId);

    this.events.emit();

    return result;
  }

  patchJob(jobKey: number, patch: StatePatchJobRequest): StateJob {
    const job = patchWorkerJob(this.db, jobKey, patch);

    this.events.emit();

    return job;
  }

  patchRun(runId: number, patch: StatePatchRunRequest): StateRun {
    const run = patchWorkerRun(this.db, runId, patch);

    this.events.emit();

    return run;
  }

  saveObservation(
    jobKey: number,
    input: StateSaveObservationRequest,
  ): { job: StateJob; observation: StateObservation } {
    const result = saveWorkerObservation(this.db, jobKey, input);

    this.events.emit();

    return result;
  }

  deleteJob(jobKey: number, workerId: string): DeleteJobResult {
    const outcome = deleteWorkerJob(this.db, jobKey, workerId);

    this.events.emit();

    if (!outcome.ok) {
      throw new StateApiError(409, outcome.conflict);
    }

    return outcome.result;
  }
}
