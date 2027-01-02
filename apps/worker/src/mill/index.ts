import { setTimeout as sleep } from "node:timers/promises";
import { iconPath } from "@openmill/assets";
import {
  FINISHED_STATES,
  SESSION_STATES,
  type AddBatchRequest,
  type AddBatchResult,
  type AddRequest,
  type AddResult,
  type AdoptRequest,
  type AdoptResult,
  type CancelResult,
  type Config,
  type HandoffRequest,
  type HandoffResult,
  type JobDetail,
  type JobList,
  type JobListQuery,
  type JobSelector,
  type JobState,
  type NeedsInputRequest,
  type NeedsInputResult,
  type Paths,
  type PruneRequest,
  type PruneResult,
  type RequeueResult,
  type StateJob,
  type StateJobListQuery,
  type WorkerStatus,
} from "@openmill/core";
import type { JobsStreamOptions, StateClient } from "@openmill/server/client";
import type { GitHub } from "../github/client.ts";
import { PrWatcher } from "../github/watcher.ts";
import { repoRoot } from "../http/errors.ts";
import { createNotify, type Notify } from "../notifier/index.ts";
import { SessionWatcher } from "../runner/session-watcher.ts";
import { unavailableRunnerReason, type Runners } from "../runner/types.ts";
import { resolveWorkerName, type ConfigReader } from "../sys/config-store.ts";
import { listJobBranchIds, resolveRepoId } from "../sys/git.ts";
import {
  createPendingActionHandler,
  type PendingActionHandler,
} from "../worker/pending-actions.ts";
import { WorkerStateSync } from "../worker/state-sync.ts";
import {
  awaitsHandOff,
  cancelJobById,
  detectHandFinished,
  handoffJobById,
  listJobsView,
  pruneJobsAction,
  requeueJobById,
  showJobById,
  toStateListQuery,
} from "./actions.ts";
import { addBatch, addJob } from "./add.ts";
import { adoptJob } from "./adopt.ts";
import type { MillDeps } from "./context.ts";
import type { RefreshPr } from "./finish-run.ts";
import { createFollowupRunner, type FollowupRunner } from "./followups.ts";
import { requestInput } from "./input-request.ts";
import { createLaunchTracker } from "./launches.ts";
import { fail } from "./lifecycle.ts";
import { applyMergeable, applyPrEvents, cleanUpMerged } from "./pr-events.ts";
import { savePrTitle } from "./pr-title.ts";
import { recoverLaunch } from "./recover.ts";
import { jobsToLaunch } from "./scheduling.ts";
import { launch } from "./session.ts";
import { applyGoneSession, applySession } from "./session-state.ts";
import { recheckAt } from "./turns.ts";

const HAND_OFF_CHECK_MS = 60_000;
const SERVER_STATUS_TIMEOUT_MS = 3_000;

export interface MillOptions extends Pick<MillDeps, "workerId" | "shutdown"> {
  state?: WorkerStateSync;
  stateClient?: StateClient;
  paths: Paths;
  config: ConfigReader;
  // The server this worker started with. config.json can name another one until the worker restarts.
  activeServer?: string;
  maxBackoffMs?: number;
  connection?: () => Pick<WorkerStatus, "tunnel" | "serverWarning">;
  runners: Runners;
  github: GitHub;
  notifier?: Notify;
  log?: (message: string) => void;
  debug?: (message: string) => void;
}

export class Mill {
  readonly state: WorkerStateSync;
  private readonly ctx: MillDeps;
  private readonly config: ConfigReader;
  private readonly activeServer: string;
  private readonly connection: () => Pick<WorkerStatus, "tunnel" | "serverWarning">;
  private readonly followups: FollowupRunner;
  private readonly pendingActions: PendingActionHandler;
  private readonly watcher: PrWatcher;
  private readonly sessions: SessionWatcher;
  private readonly handOffCheckedAt = new Map<number, number>();
  private readonly backfills = new Set<Promise<void>>();
  private readonly knownOwnedStates = new Map<number, JobState>();
  private handOffTimer: NodeJS.Timeout | undefined;
  private handOffCheck: Promise<void> | undefined;
  private closed = false;

  constructor({
    state,
    stateClient,
    config,
    workerId,
    activeServer = config.get().activeServer,
    maxBackoffMs,
    connection = () => ({ tunnel: null, serverWarning: null }),
    log = () => {},
    debug = () => {},
    ...options
  }: MillOptions) {
    this.config = config;
    this.activeServer = activeServer;
    this.connection = connection;
    this.state =
      state ??
      new WorkerStateSync({
        workerId,
        workerName: () => resolveWorkerName(config.get()),
        maxBackoffMs,
        log,
      });

    if (stateClient) {
      this.state.attach(stateClient);
    }

    this.state.setHandlers({
      onConnect: () => this.reconcile(),
      onUpdate: () => this.handleStateUpdate(),
    });

    this.ctx = {
      ...options,
      state: this.state,
      workerId,
      log,
      notifier:
        options.notifier ??
        createNotify({ config, log, notifierApp: options.paths.notifierApp, iconPath }),
      launches: createLaunchTracker(),
      onSchedule: () => this.schedule(),
    };

    const refreshPr: RefreshPr = (job) => this.watcher.refresh(job);

    this.followups = createFollowupRunner(this.ctx, config);
    this.pendingActions = createPendingActionHandler(this.ctx, this.followups);
    this.sessions = new SessionWatcher({
      jobs: () => this.state.ownedJobs(),
      runners: options.runners,
      onSession: async (job, session) => {
        if (session === "gone") {
          await applyGoneSession(this.ctx, job.key, job.threadId, refreshPr);
        } else {
          await applySession(this.ctx, job.key, session, refreshPr);
        }

        // Waking the session watcher from its own check would make it check forever.
        this.advanceJobs();
      },
      recheckAt: (job, session, now) => recheckAt(this.state.latestRun(job.key), session, now),
      log,
    });
    this.watcher = new PrWatcher({
      state: this.state,
      github: options.github,
      config,
      onChange: async (job, prEvents, observation, hadOpenRun) => {
        await applyPrEvents(this.ctx, job, prEvents, observation, hadOpenRun);
        this.schedule();
      },
      onTitle: (job, title) => savePrTitle(this.ctx, job, title),
      onMergeable: async (job, mergeable) => {
        await applyMergeable(this.ctx, job.key, mergeable);
        this.schedule();
      },
      log,
      debug,
    });
  }

  connect(client: StateClient): Promise<void> {
    return this.state.connect(client);
  }

  async suggestId({ repo, target }: Pick<AddRequest, "repo" | "target">): Promise<string> {
    const repoPath = await repoRoot(repo);
    const [repoId, existingBranchIds] = await Promise.all([
      resolveRepoId(repoPath),
      listJobBranchIds(repoPath),
    ]);
    const { id } = await this.state.client().jobs.suggestId({
      repoId,
      repoPath,
      target,
      existingBranchIds,
    });

    return id;
  }

  private currentConfig(): Promise<Config> {
    return this.config.refresh ? this.config.refresh() : Promise.resolve(this.config.get());
  }

  async add(request: AddRequest): Promise<AddResult> {
    return addJob(this.ctx, request, await this.currentConfig());
  }

  async addBatch(request: AddBatchRequest): Promise<AddBatchResult> {
    return addBatch(this.ctx, request, await this.currentConfig());
  }

  async adopt(request: AdoptRequest): Promise<AdoptResult> {
    return adoptJob(this.ctx, request, await this.currentConfig());
  }

  requestInput(request: NeedsInputRequest): Promise<NeedsInputResult> {
    return requestInput(this.ctx, request);
  }

  list(query: JobListQuery): Promise<JobList> {
    this.checkHandOffs();

    return listJobsView(this.ctx, query);
  }

  show(id: string, selector?: JobSelector): Promise<JobDetail> {
    return showJobById(this.ctx, id, selector);
  }

  cancel(id: string, selector?: JobSelector): Promise<CancelResult> {
    return cancelJobById(this.ctx, this.pendingActions, id, selector);
  }

  async requeue(id: string, selector?: JobSelector): Promise<RequeueResult> {
    return requeueJobById(this.ctx, id, selector, await this.currentConfig());
  }

  handoff(id: string, request: HandoffRequest, selector?: JobSelector): Promise<HandoffResult> {
    return handoffJobById(this.ctx, id, request, selector);
  }

  prune(request: PruneRequest): Promise<PruneResult> {
    return pruneJobsAction(this.ctx, this.pendingActions, request);
  }

  resolveListQuery(query: JobListQuery): Promise<StateJobListQuery> {
    return toStateListQuery(query);
  }

  streamEvents(query: StateJobListQuery, options: JobsStreamOptions): Promise<void> {
    return this.state.client().events.stream(query, options);
  }

  async status(version: string): Promise<WorkerStatus> {
    const config = this.config.get();
    const owned = this.state.ownedJobs();
    // A tunnel to a host that went away can hang until ssh notices, and status must not.
    const serverStatus = await Promise.race([
      this.state
        .client()
        .status()
        .catch(() => undefined),
      sleep(SERVER_STATUS_TIMEOUT_MS, undefined, { ref: false }),
    ]);

    return {
      version,
      pid: process.pid,
      workerId: this.ctx.workerId,
      workerName: resolveWorkerName(config),
      activeServer: this.activeServer,
      serverConnected: this.state.isConnected(),
      ...this.connection(),
      running: serverStatus?.running ?? countRunning(owned),
      queued: serverStatus?.queued ?? owned.filter((job) => job.state === "queued").length,
      serverVersion: serverStatus?.version ?? null,
      serverProtocolVersion: serverStatus?.protocolVersion ?? null,
      workers: serverStatus?.workers ?? [],
    };
  }

  schedule(): void {
    this.advanceJobs();
    this.sessions.wake();
  }

  private handleStateUpdate(): void {
    if (this.closed) {
      return;
    }

    this.cleanUpNewlyMerged();
    this.pendingActions.processPending();
    this.schedule();
  }

  private cleanUpNewlyMerged(): void {
    const owned = this.state.ownedJobs();
    const currentKeys = new Set<number>();

    for (const job of owned) {
      currentKeys.add(job.key);

      const previous = this.knownOwnedStates.get(job.key);

      this.knownOwnedStates.set(job.key, job.state);

      // If a sibling worker observed our PR merge, clean up the local worktree once.
      if (previous !== undefined && previous !== "merged" && job.state === "merged") {
        const headSha = this.state.getObservation(job.key)?.headSha;
        const live = SESSION_STATES.includes(previous);

        void cleanUpMerged(this.ctx, job, live, headSha).catch((error: unknown) =>
          this.ctx.log(`cleaning up sibling-merged job ${job.id} failed: ${String(error)}`),
        );
      }
    }

    for (const key of this.knownOwnedStates.keys()) {
      if (!currentKeys.has(key)) {
        this.knownOwnedStates.delete(key);
      }
    }
  }

  private advanceJobs(): void {
    // Nothing can be saved while disconnected, and failed follow-ups would retry in a tight loop.
    // Reconnecting schedules again.
    if (this.closed || !this.state.isConnected()) {
      return;
    }

    const config = this.config.get();

    for (const job of jobsToLaunch(this.ctx, config)) {
      launch(this.ctx, job.key, config, () => this.sessions.wake());
    }

    this.followups.run();
    this.watcher.wake();
    this.scheduleHandOffCheck(this.state.ownedJobs());
  }

  private scheduleHandOffCheck(jobs: StateJob[]): void {
    const waiting = jobs.some(awaitsHandOff);

    if (!waiting) {
      clearTimeout(this.handOffTimer);
      this.handOffTimer = undefined;

      return;
    }

    if (this.closed || this.handOffTimer) {
      return;
    }

    this.handOffTimer = setTimeout(() => {
      this.handOffTimer = undefined;
      this.checkHandOffs();
      this.scheduleHandOffCheck(this.state.ownedJobs());
    }, HAND_OFF_CHECK_MS);
  }

  // Finding hand-off PRs shells out to gh per job, so ls runs it in the background.
  private checkHandOffs(): void {
    if (this.closed || this.handOffCheck) {
      return;
    }

    const now = Date.now();
    const candidates = this.state.ownedJobs().filter(awaitsHandOff);
    const keys = new Set(candidates.map((job) => job.key));
    const due = candidates.filter(
      (job) => now - (this.handOffCheckedAt.get(job.key) ?? -Infinity) >= HAND_OFF_CHECK_MS,
    );

    for (const key of this.handOffCheckedAt.keys()) {
      if (!keys.has(key)) {
        this.handOffCheckedAt.delete(key);
      }
    }

    if (due.length === 0) {
      return;
    }

    for (const job of due) {
      this.handOffCheckedAt.set(job.key, now);
    }

    this.handOffCheck = detectHandFinished(this.ctx, due)
      .then((moved) => {
        if (moved.size > 0) {
          this.schedule();
        }
      })
      .catch((error: unknown) => this.ctx.log(`checking hand-offs failed: ${String(error)}`))
      .finally(() => {
        this.handOffCheck = undefined;
      });
  }

  async reconcile(): Promise<void> {
    this.cleanUpNewlyMerged();

    for (const job of this.state.ownedJobs()) {
      if (job.state === "running" && !this.ctx.launches.isLaunching(job.key)) {
        if (this.ctx.runners[job.runner] === undefined) {
          await fail(
            this.ctx,
            job.key,
            this.state.latestRun(job.key),
            unavailableRunnerReason(job.runner),
          );
        } else if (job.threadId === null) {
          recoverLaunch(this.ctx, job, () => this.sessions.wake());
        }
      }

      if (
        !FINISHED_STATES.includes(job.state) &&
        job.threadId !== null &&
        job.sessionLabel === null
      ) {
        this.backfillSessionLabel(job.key, job.runner, job.threadId);
      }
    }

    this.pendingActions.processPending();
    this.schedule();
    this.watcher.poll();
    void this.sessions.poll();
  }

  private backfillSessionLabel(
    key: number,
    runnerName: StateJob["runner"],
    threadId: string,
  ): void {
    const runner = this.ctx.runners[runnerName];

    if (!runner?.describeSession) {
      return;
    }

    const task = runner
      .describeSession(threadId)
      .then(async (label) => {
        if (!label) {
          return;
        }

        const current = this.state.getJob(key);

        if (current?.threadId === threadId && current.sessionLabel === null) {
          await this.state.patchJob(key, { sessionLabel: label });
        }
      })
      .catch((error: unknown) =>
        this.ctx.log(`describing session ${threadId} failed: ${String(error)}`),
      )
      .finally(() => {
        this.backfills.delete(task);
      });

    this.backfills.add(task);
  }

  async close(): Promise<void> {
    this.closed = true;
    clearTimeout(this.handOffTimer);
    await Promise.all([
      this.state.close(),
      this.watcher.close(),
      this.sessions.close(),
      this.handOffCheck,
      this.ctx.launches.drain(),
      this.pendingActions.drain(),
      this.followups.close(),
      Promise.allSettled(this.backfills),
    ]);
  }
}

function countRunning(jobs: readonly StateJob[]): number {
  return jobs.filter((job) => job.state === "running").length;
}
