import { iconPath } from "@openmill/assets";
import {
  FINISHED_STATES,
  jobsToStart,
  prioritize,
  resolveRepoConfig,
  waitingUpdates,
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
  type SchedulableJob,
} from "@openmill/core";
import {
  getJob,
  latestRun,
  listDependencies,
  listJobs,
  setSessionLabel,
  updateJob,
  type Db,
  type Job,
} from "@openmill/db";
import type { GitHub } from "../github/client.ts";
import { PrWatcher } from "../github/watcher.ts";
import { repoRoot } from "../http/validate.ts";
import { createNotify, type Notify } from "../notifier/index.ts";
import { SessionWatcher } from "../runner/session-watcher.ts";
import { unavailableRunnerReason, type Runners } from "../runner/types.ts";
import { resolveWorkerName, type ConfigReader } from "../sys/config-store.ts";
import type { EventBus } from "../sys/events.ts";
import { resolveRepoId } from "../sys/git.ts";
import {
  awaitsHandOff,
  cancelJob,
  detectHandFinished,
  handoffJob,
  listJobsView,
  requeueJob,
  resolveJob,
  showJob,
} from "./actions.ts";
import { addBatch, addJob } from "./add.ts";
import { suggestJobId } from "./job-id.ts";
import { adoptJob } from "./adopt.ts";
import type { MillDeps } from "./context.ts";
import type { RefreshPr } from "./finish-run.ts";
import { createFollowupRunner, type FollowupRunner } from "./followups.ts";
import { requestInput } from "./input-request.ts";
import { createLaunchTracker } from "./launches.ts";
import { fail } from "./lifecycle.ts";
import { applyMergeable, applyPrEvents } from "./pr-events.ts";
import { savePrTitle } from "./pr-title.ts";
import { pruneJobs } from "./prune.ts";
import { backfillLegacyJobs, recoverLaunch } from "./recover.ts";
import { crossGroupBlocks, graphFor, launch } from "./session.ts";
import { applyGoneSession, applySession } from "./session-state.ts";
import { recheckAt } from "./turns.ts";

const HAND_OFF_CHECK_MS = 60_000;

export interface MillOptions {
  db: Db;
  paths: Paths;
  config: ConfigReader;
  workerId: string;
  runners: Runners;
  github: GitHub;
  events: EventBus;
  notifier?: Notify;
  log?: (message: string) => void;
  debug?: (message: string) => void;
}

export class Mill {
  private readonly ctx: MillDeps;
  private readonly config: ConfigReader;
  private readonly followups: FollowupRunner;
  private readonly watcher: PrWatcher;
  private readonly sessions: SessionWatcher;
  private readonly handOffCheckedAt = new Map<number, number>();
  private readonly backfills = new Set<Promise<void>>();
  private handOffTimer: NodeJS.Timeout | undefined;
  private handOffCheck: Promise<void> | undefined;
  private closed = false;

  constructor({
    config,
    workerId,
    log = () => {},
    debug = () => {},
    events,
    ...options
  }: MillOptions) {
    this.config = config;
    this.ctx = {
      ...options,
      workerId,
      log,
      notifier:
        options.notifier ??
        createNotify({ config, log, notifierApp: options.paths.notifierApp, iconPath }),
      launches: createLaunchTracker(),
      onChange: () => events.emit(),
      onSchedule: () => this.schedule(),
    };

    const refreshPr: RefreshPr = (job) => this.watcher.refresh(job);

    this.followups = createFollowupRunner(this.ctx, config);
    this.sessions = new SessionWatcher({
      db: options.db,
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
      recheckAt: (job, session, now) => recheckAt(latestRun(this.ctx.db, job.key), session, now),
      log,
    });
    this.watcher = new PrWatcher({
      db: options.db,
      github: options.github,
      config,
      onChange: (job, prEvents, observation) => {
        applyPrEvents(this.ctx, job.key, prEvents, observation);
        this.schedule();
      },
      onTitle: (job, title) => savePrTitle(this.ctx, job, title),
      onMergeable: (job, mergeable) => {
        applyMergeable(this.ctx, job.key, mergeable);
        this.schedule();
      },
      log,
      debug,
    });
  }

  async suggestId({ repo, target }: Pick<AddRequest, "repo" | "target">): Promise<string> {
    return suggestJobId(this.ctx.db, await repoRoot(repo), target);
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

    return listJobsView(this.ctx.db, query);
  }

  view(query: JobListQuery): Promise<JobList> {
    return listJobsView(this.ctx.db, query);
  }

  resolve(id: string, selector?: JobSelector): Promise<Job> {
    return resolveJob(this.ctx.db, id, selector);
  }

  show(job: Job): JobDetail {
    return showJob(this.ctx.db, job);
  }

  cancel(job: Job): Promise<CancelResult> {
    return cancelJob(this.ctx, job);
  }

  async requeue(job: Job): Promise<RequeueResult> {
    return requeueJob(this.ctx, job, await this.currentConfig());
  }

  handoff(job: Job, request: HandoffRequest): Promise<HandoffResult> {
    return handoffJob(this.ctx, job, request);
  }

  async prune({ states, before, repo, dryRun }: PruneRequest): Promise<PruneResult> {
    const root = repo === undefined ? undefined : await repoRoot(repo);
    const filter = {
      states,
      before: before === undefined ? undefined : new Date(before),
      repo: root === undefined ? undefined : await resolveRepoId(root),
      repoPath: root,
    };
    const result = await pruneJobs(this.ctx, this.followups, filter, dryRun);

    this.schedule();

    return result;
  }

  status(): { pid: number; running: number; queued: number } {
    const jobs = listJobs(this.ctx.db);

    return {
      pid: process.pid,
      running: countRunning(jobs),
      queued: jobs.filter((job) => job.state === "queued").length,
    };
  }

  schedule(): void {
    this.advanceJobs();
    this.sessions.wake();
  }

  private advanceJobs(): void {
    if (this.closed) {
      return;
    }

    const { db } = this.ctx;
    const config = this.config.get();
    const jobs = listJobs(db);
    const allByKey = new Map(jobs.map((job) => [job.key, job]));
    const repos = Map.groupBy(jobs, (job) => job.repoId);
    const edges = listDependencies(db);
    const runningByPath = new Map<string, number>();

    for (const job of jobs) {
      if (job.state === "running") {
        runningByPath.set(job.repoPath, (runningByPath.get(job.repoPath) ?? 0) + 1);
      }
    }

    const eligible: Job[] = [];

    for (const [, repoJobs] of repos) {
      const graph = graphFor(repoJobs, edges);
      const byId = new Map(repoJobs.map((job) => [job.id, job]));
      const repoByKey = new Map(repoJobs.map((job) => [job.key, job]));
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
      const externalBlocks = crossGroupBlocks(repoByKey, allByKey, edges);

      for (const [id, update] of waitingUpdates(graph, states, externalBlocks)) {
        updateJob(db, (byId.get(id) as Job).key, update);
        states.set(id, { ...(states.get(id) as SchedulableJob), ...update });
      }

      for (const id of jobsToStart(graph, states, repoJobs.length)) {
        eligible.push(byId.get(id) as Job);
      }
    }

    const candidates: Job[] = [];

    for (const [repoPath, pathJobs] of Map.groupBy(eligible, (job) => job.repoPath)) {
      const pathSlots =
        resolveRepoConfig(config, repoPath).concurrency - (runningByPath.get(repoPath) ?? 0);

      candidates.push(...prioritize(pathJobs, pathSlots));
    }

    for (const job of prioritize(candidates, config.concurrency - countRunning(jobs))) {
      launch(this.ctx, job.key, config, () => this.sessions.wake());
    }

    this.followups.run();
    this.watcher.wake();
    this.scheduleHandOffCheck(jobs);
    this.ctx.onChange();
  }

  private scheduleHandOffCheck(jobs: Job[]): void {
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
      this.scheduleHandOffCheck(listJobs(this.ctx.db));
    }, HAND_OFF_CHECK_MS);
  }

  // Finding hand-off PRs shells out to gh per job, so ls runs it in the background.
  private checkHandOffs(): void {
    if (this.closed || this.handOffCheck) {
      return;
    }

    const now = Date.now();
    const candidates = listJobs(this.ctx.db).filter(awaitsHandOff);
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

  async prepare(): Promise<void> {
    await backfillLegacyJobs(this.ctx.db, this.ctx.workerId, resolveWorkerName(this.config.get()));
  }

  start(): void {
    const { db } = this.ctx;

    for (const job of listJobs(db)) {
      if (job.state === "running") {
        if (this.ctx.runners[job.runner] === undefined) {
          fail(this.ctx, job.key, latestRun(db, job.key), unavailableRunnerReason(job.runner));
        } else if (job.threadId === null) {
          recoverLaunch(this.ctx, job, () => this.sessions.wake());
        }
      }

      if (
        !FINISHED_STATES.includes(job.state as JobState) &&
        job.threadId !== null &&
        job.sessionLabel === null
      ) {
        this.backfillSessionLabel(job.key, job.runner, job.threadId);
      }
    }

    this.schedule();
    this.watcher.poll();
    void this.sessions.poll();
  }

  async reconcile(): Promise<void> {
    await this.prepare();
    this.start();
  }

  private backfillSessionLabel(key: number, runnerName: Job["runner"], threadId: string): void {
    const runner = this.ctx.runners[runnerName];

    if (!runner?.describeSession) {
      return;
    }

    const task = runner
      .describeSession(threadId)
      .then((label) => {
        if (!label) {
          return;
        }

        const current = getJob(this.ctx.db, key);

        if (current?.threadId === threadId && current.sessionLabel === null) {
          setSessionLabel(this.ctx.db, key, label);

          if (!this.closed) {
            this.ctx.onChange();
          }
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
      this.watcher.close(),
      this.sessions.close(),
      this.handOffCheck,
      this.ctx.launches.drain(),
      this.followups.close(),
      Promise.allSettled(this.backfills),
    ]);
  }
}

function countRunning(jobs: Job[]): number {
  return jobs.filter((job) => job.state === "running").length;
}
