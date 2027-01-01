import { setTimeout as sleep } from "node:timers/promises";
import type {
  ClaimLaunchResult,
  DeleteJobResult,
  StateCreateRunRequest,
  StateDependency,
  StateJob,
  StateObservation,
  StatePatchJobRequest,
  StatePatchRunRequest,
  StateRun,
  StateSaveObservationRequest,
  WorkerStateSnapshot,
} from "@openmill/core";
import type { StateClient } from "@openmill/server/client";
import { ApiError } from "../http/errors.ts";

const DEFAULT_MIN_BACKOFF_MS = 500;
const DEFAULT_MAX_BACKOFF_MS = 15_000;

export interface WorkerStateSyncOptions {
  workerId: string;
  workerName: () => string;
  onConnect?: () => void | Promise<void>;
  onUpdate?: () => void;
  log?: (message: string) => void;
  minBackoffMs?: number;
  maxBackoffMs?: number;
}

export class WorkerStateSync {
  readonly workerId: string;
  private readonly workerName: () => string;
  private onConnect: () => void | Promise<void>;
  private onUpdate: () => void;
  private readonly log: (message: string) => void;
  private readonly minBackoffMs: number;
  private readonly maxBackoffMs: number;

  private stateClient: StateClient | undefined;
  private jobsByKey = new Map<number, StateJob>();
  private runsByJobKey = new Map<number, StateRun[]>();
  private runsById = new Map<number, StateRun>();
  private obsByJobKey = new Map<number, StateObservation>();
  private deps: StateDependency[] = [];

  private connected = false;
  private closed = false;
  private serverId: string | undefined;
  private revision = 0;
  private generation = 0;
  private streamAbort: AbortController | undefined;
  private loop: Promise<void> | undefined;
  private connectWork: Promise<void> = Promise.resolve();
  private readonly obsLocks = new Map<number, Promise<void>>();

  constructor({
    workerId,
    workerName,
    onConnect = () => {},
    onUpdate = () => {},
    log = () => {},
    minBackoffMs = DEFAULT_MIN_BACKOFF_MS,
    maxBackoffMs = DEFAULT_MAX_BACKOFF_MS,
  }: WorkerStateSyncOptions) {
    this.workerId = workerId;
    this.workerName = workerName;
    this.onConnect = onConnect;
    this.onUpdate = onUpdate;
    this.log = log;
    this.minBackoffMs = minBackoffMs;
    this.maxBackoffMs = maxBackoffMs;
  }

  attach(client: StateClient): void {
    this.stateClient = client;
  }

  setHandlers(handlers: { onConnect?: () => void | Promise<void>; onUpdate?: () => void }): void {
    if (handlers.onConnect) {
      this.onConnect = handlers.onConnect;
    }

    if (handlers.onUpdate) {
      this.onUpdate = handlers.onUpdate;
    }
  }

  connect(client: StateClient): Promise<void> {
    this.disconnectStream();
    this.closed = false;
    this.stateClient = client;

    const generation = ++this.generation;
    const abort = new AbortController();
    const firstSync = Promise.withResolvers<void>();

    this.streamAbort = abort;
    abort.signal.addEventListener("abort", () => firstSync.resolve(), { once: true });
    this.loop = this.runLoop(client, generation, abort.signal, firstSync.resolve);

    return firstSync.promise;
  }

  async close(): Promise<void> {
    this.closed = true;
    this.disconnectStream();
    await Promise.allSettled([this.loop, this.connectWork]);
  }

  isClosed(): boolean {
    return this.closed;
  }

  isConnected(): boolean {
    return this.connected;
  }

  client(): StateClient {
    if (!this.stateClient) {
      throw new ApiError(503, "worker is not connected to a state server");
    }

    return this.stateClient;
  }

  jobs(): StateJob[] {
    return [...this.jobsByKey.values()];
  }

  ownedJobs(): StateJob[] {
    return [...this.jobsByKey.values()].filter((job) => job.workerId === this.workerId);
  }

  getJob(key: number): StateJob | undefined {
    return this.jobsByKey.get(key);
  }

  findJob(repoId: string, id: string): StateJob | undefined {
    for (const job of this.jobsByKey.values()) {
      if (job.repoId === repoId && job.id === id) {
        return job;
      }
    }

    return undefined;
  }

  runsFor(jobKey: number): StateRun[] {
    return this.runsByJobKey.get(jobKey) ?? [];
  }

  latestRun(jobKey: number): StateRun | undefined {
    return this.runsByJobKey.get(jobKey)?.at(-1);
  }

  getRun(runId: number): StateRun | undefined {
    return this.runsById.get(runId);
  }

  getObservation(jobKey: number): StateObservation | undefined {
    return this.obsByJobKey.get(jobKey);
  }

  dependencies(): StateDependency[] {
    return this.deps;
  }

  applySnapshot(snapshot: WorkerStateSnapshot): boolean {
    if (snapshot.serverId !== undefined && snapshot.serverId !== this.serverId) {
      this.serverId = snapshot.serverId;
      this.revision = 0;
    }

    if (snapshot.revision !== undefined && snapshot.revision < this.revision) {
      return false;
    }

    if (snapshot.revision !== undefined) {
      this.revision = snapshot.revision;
    }

    this.jobsByKey = new Map(snapshot.jobs.map((job) => [job.key, job]));
    this.obsByJobKey = new Map(snapshot.observations.map((obs) => [obs.jobKey, obs]));
    this.deps = snapshot.dependencies;

    const byJob = new Map<number, StateRun[]>();
    const byId = new Map<number, StateRun>();

    for (const run of snapshot.runs) {
      byId.set(run.id, run);
      const list = byJob.get(run.jobKey);

      if (list) {
        list.push(run);
      } else {
        byJob.set(run.jobKey, [run]);
      }
    }

    for (const list of byJob.values()) {
      list.sort((left, right) => left.id - right.id);
    }

    this.runsByJobKey = byJob;
    this.runsById = byId;

    return true;
  }

  async refresh(): Promise<WorkerStateSnapshot> {
    const snapshot = await this.client().worker.state(this.workerId);

    this.applySnapshot(snapshot);

    return snapshot;
  }

  async claimLaunch(jobKey: number): Promise<ClaimLaunchResult> {
    const result = await this.client().worker.claimLaunch(jobKey, this.workerId);

    if (this.shouldApplyRevision(result.revision)) {
      this.jobsByKey.set(result.job.key, result.job);
      this.upsertRun(result.run);
    }

    return result;
  }

  async patchJob(jobKey: number, patch: Omit<StatePatchJobRequest, "workerId">): Promise<StateJob> {
    const { job, revision } = await this.client().worker.patchJob(jobKey, {
      ...patch,
      workerId: this.workerId,
    });

    if (this.shouldApplyRevision(revision)) {
      this.jobsByKey.set(job.key, job);
    }

    if (patch.parentMoved || patch.parentMerged || patch.state === "merged") {
      await this.refresh();
    }

    return job;
  }

  async createRun(
    jobKey: number,
    input: Omit<StateCreateRunRequest, "workerId">,
  ): Promise<StateRun> {
    const { job, run, revision } = await this.client().worker.createRun(jobKey, {
      ...input,
      workerId: this.workerId,
    });

    if (this.shouldApplyRevision(revision)) {
      this.jobsByKey.set(job.key, job);
      this.upsertRun(run);
    }

    return run;
  }

  async patchRun(runId: number, patch: StatePatchRunRequest): Promise<StateRun> {
    const { run, revision } = await this.client().worker.patchRun(runId, patch);

    if (this.shouldApplyRevision(revision)) {
      this.upsertRun(run);
    }

    return run;
  }

  saveObservation(
    jobKey: number,
    input: Omit<StateSaveObservationRequest, "workerId">,
  ): Promise<{ job: StateJob; observation: StateObservation }> {
    return this.withObservationLock(jobKey, async () => {
      const result = await this.client().worker.saveObservation(jobKey, {
        ...input,
        workerId: this.workerId,
      });

      if (this.shouldApplyRevision(result.revision)) {
        this.jobsByKey.set(result.job.key, result.job);
        this.obsByJobKey.set(result.observation.jobKey, result.observation);
      }

      if (result.job.state === "merged") {
        await this.refresh();
      }

      return result;
    });
  }

  updateObservation(
    jobKey: number,
    patch: Partial<Pick<StateSaveObservationRequest, "readyNotifiedSha" | "mergeable">>,
  ): Promise<void> {
    return this.withObservationLock(jobKey, async () => {
      const stored = this.obsByJobKey.get(jobKey);

      if (!stored) {
        return;
      }

      const result = await this.client().worker.saveObservation(jobKey, {
        workerId: this.workerId,
        prUrl: stored.prUrl,
        polledAt: stored.polledAt,
        state: stored.state,
        headSha: stored.headSha,
        checks: stored.checks,
        unresolvedThreads: stored.unresolvedThreads,
        heldThreads: stored.heldThreads,
        latestReviewId: stored.latestReviewId,
        threadComments: stored.threadComments,
        changesRequestedReviewId: stored.changesRequestedReviewId,
        readyNotifiedSha:
          patch.readyNotifiedSha !== undefined ? patch.readyNotifiedSha : stored.readyNotifiedSha,
        mergeable: patch.mergeable !== undefined ? patch.mergeable : stored.mergeable,
      });

      if (this.shouldApplyRevision(result.revision)) {
        this.jobsByKey.set(result.job.key, result.job);
        this.obsByJobKey.set(result.observation.jobKey, result.observation);
      }
    });
  }

  async deleteJob(jobKey: number): Promise<DeleteJobResult> {
    const result = await this.client().worker.deleteJob(jobKey, this.workerId);

    if (this.shouldApplyRevision(result.revision)) {
      this.jobsByKey.delete(jobKey);
      this.obsByJobKey.delete(jobKey);

      for (const run of this.runsByJobKey.get(jobKey) ?? []) {
        this.runsById.delete(run.id);
      }

      this.runsByJobKey.delete(jobKey);
      this.deps = this.deps.filter(([job, dep]) => job !== jobKey && dep !== jobKey);
    }

    return result;
  }

  private shouldApplyRevision(revision: number | undefined): boolean {
    if (revision === undefined) {
      return true;
    }

    if (revision < this.revision) {
      return false;
    }

    this.revision = revision;

    return true;
  }

  private withObservationLock<T>(jobKey: number, task: () => Promise<T>): Promise<T> {
    const previous = this.obsLocks.get(jobKey) ?? Promise.resolve();
    const run = previous.catch(() => {}).then(task);
    const settled = run.then(
      () => {},
      () => {},
    );

    this.obsLocks.set(jobKey, settled);
    void settled.finally(() => {
      if (this.obsLocks.get(jobKey) === settled) {
        this.obsLocks.delete(jobKey);
      }
    });

    return run;
  }

  private upsertRun(run: StateRun): void {
    this.runsById.set(run.id, run);
    const list = this.runsByJobKey.get(run.jobKey);

    if (!list) {
      this.runsByJobKey.set(run.jobKey, [run]);

      return;
    }

    const index = list.findIndex((existing) => existing.id === run.id);

    if (index === -1) {
      list.push(run);
      list.sort((left, right) => left.id - right.id);
    } else {
      list[index] = run;
    }
  }

  private disconnectStream(): void {
    this.connected = false;
    this.streamAbort?.abort();
    this.streamAbort = undefined;
  }

  private async runLoop(
    client: StateClient,
    generation: number,
    signal: AbortSignal,
    resolveFirstSync: () => void,
  ): Promise<void> {
    let backoff = this.minBackoffMs;
    let resolvedFirst = false;
    let lastProblem: string | undefined;

    while (!this.closed && !signal.aborted && this.generation === generation) {
      let connectedThisAttempt = false;

      try {
        await client.worker.events(
          { workerId: this.workerId, workerName: this.workerName() },
          {
            signal,
            onEvent: (event) => {
              if (signal.aborted || this.generation !== generation) {
                return;
              }

              if (event.event === "snapshot" && !connectedThisAttempt) {
                if (event.data.serverId === undefined) {
                  this.revision = 0;
                }

                this.applySnapshot(event.data);
                connectedThisAttempt = true;
                this.connected = true;
                backoff = this.minBackoffMs;
                lastProblem = undefined;

                const notify = this.connectWork
                  .catch(() => {})
                  .then(async () => {
                    if (signal.aborted || this.generation !== generation) {
                      return;
                    }

                    await this.onConnect();
                  })
                  .catch((error: unknown) => {
                    this.log(`worker reconcile after connect failed: ${String(error)}`);
                  })
                  .finally(() => {
                    if (!resolvedFirst) {
                      resolvedFirst = true;
                      resolveFirstSync();
                    }
                  });

                this.connectWork = notify;
              } else if (this.applySnapshot(event.data)) {
                this.onUpdate();
              }
            },
          },
        );
      } catch (error) {
        // The server can be gone for hours, so log each problem once.
        if (!signal.aborted && !this.closed && String(error) !== lastProblem) {
          lastProblem = String(error);
          this.log(`state server stream disconnected: ${lastProblem}`);
        }
      } finally {
        if (this.generation === generation) {
          this.connected = false;
        }
      }

      if (this.closed || signal.aborted || this.generation !== generation) {
        break;
      }

      await sleep(backoff, undefined, { signal }).catch(() => {});
      backoff = Math.min(backoff * 2, this.maxBackoffMs);
    }

    if (!resolvedFirst) {
      resolvedFirst = true;
      resolveFirstSync();
    }
  }
}
