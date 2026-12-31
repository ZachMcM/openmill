import { iconPath } from "@openmill/assets";
import {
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
  type InputRequest,
  type InputRequestResult,
  type JobDetail,
  type JobList,
  type JobListQuery,
  type JobState,
  type OpenResult,
  type Paths,
  type PruneRequest,
  type PruneResult,
  type SchedulableJob,
} from "@openmill/core";
import { latestRun, listDependencies, listJobs, updateJob, type Db, type Job } from "@openmill/db";
import type { GitHub } from "../github/client.ts";
import { PrWatcher } from "../github/watcher.ts";
import { repoRoot } from "../http/validate.ts";
import { createNotify, type Notify } from "../notifier/index.ts";
import { ThreadWatcher } from "../runner/thread-watcher.ts";
import { unavailableRunnerReason, type Runners } from "../runner/types.ts";
import type { ConfigReader } from "../sys/config-store.ts";
import type { EventBus } from "../sys/events.ts";
import {
  awaitsHandOff,
  cancelJob,
  detectHandFinished,
  listJobsView,
  openJob,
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
import { acknowledgeRequest, requestInput } from "./input-request.ts";
import { createLaunchTracker } from "./launches.ts";
import { fail } from "./lifecycle.ts";
import { applyMergeable, applyPrEvents } from "./pr-events.ts";
import { savePrTitle } from "./pr-title.ts";
import { pruneJobs } from "./prune.ts";
import { recoverLaunch } from "./recover.ts";
import { graphFor, launch } from "./session.ts";
import { applyGoneSession, applyThread } from "./threads.ts";
import { recheckAt } from "./turns.ts";

const HAND_OFF_CHECK_MS = 60_000;

export interface MillOptions {
  db: Db;
  paths: Paths;
  config: ConfigReader;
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
  private readonly threads: ThreadWatcher;
  private readonly handOffCheckedAt = new Map<number, number>();
  private handOffTimer: NodeJS.Timeout | undefined;
  private handOffCheck: Promise<void> | undefined;
  private closed = false;

  constructor({ config, log = () => {}, debug = () => {}, events, ...options }: MillOptions) {
    this.config = config;
    this.ctx = {
      ...options,
      log,
      debug,
      notifier:
        options.notifier ??
        createNotify({ config, log, notifierApp: options.paths.notifierApp, iconPath }),
      launches: createLaunchTracker(),
      onChange: () => events.emit(),
      onSchedule: () => this.schedule(),
    };

    const refreshPr: RefreshPr = (job) => this.watcher.refresh(job);

    this.followups = createFollowupRunner(this.ctx, config);
    this.threads = new ThreadWatcher({
      db: options.db,
      runners: options.runners,
      onThread: async (job, thread) => {
        if (thread === "gone") {
          await applyGoneSession(this.ctx, job.key, job.threadId, refreshPr);
        } else {
          await applyThread(this.ctx, job.key, thread, refreshPr);
        }

        // Waking the thread watcher from its own check would make it check forever.
        this.advanceJobs();
      },
      recheckAt: (job, thread, now) => recheckAt(latestRun(this.ctx.db, job.key), thread, now),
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

  add(request: AddRequest): Promise<AddResult> {
    return addJob(this.ctx, request, this.config.get());
  }

  addBatch(request: AddBatchRequest): Promise<AddBatchResult> {
    return addBatch(this.ctx, request, this.config.get());
  }

  adopt(request: AdoptRequest): Promise<AdoptResult> {
    return adoptJob(this.ctx, request, this.config.get());
  }

  list(query: JobListQuery): Promise<JobList> {
    this.checkHandOffs();

    return listJobsView(this.ctx.db, query);
  }

  view(query: JobListQuery): Promise<JobList> {
    return listJobsView(this.ctx.db, query);
  }

  resolve(id: string, repo?: string): Promise<Job> {
    return resolveJob(this.ctx.db, id, repo);
  }

  show(job: Job): JobDetail {
    return showJob(this.ctx.db, job);
  }

  open(job: Job): Promise<OpenResult> {
    return openJob(this.ctx, job, this.config.get());
  }

  cancel(job: Job): Promise<CancelResult> {
    return cancelJob(this.ctx, job);
  }

  requestInput(request: InputRequest): Promise<InputRequestResult> {
    return requestInput(this.ctx, request);
  }

  acknowledge(job: Job): Promise<JobState> {
    return acknowledgeRequest(this.ctx, job, (current) => this.watcher.refresh(current));
  }

  requeue(job: Job): Promise<JobState> {
    return requeueJob(this.ctx, job);
  }

  async prune({ states, before, repo, dryRun }: PruneRequest): Promise<PruneResult> {
    const filter = {
      states,
      before: before === undefined ? undefined : new Date(before),
      repo: repo === undefined ? undefined : await repoRoot(repo),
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
    this.threads.wake();
  }

  private advanceJobs(): void {
    if (this.closed) {
      return;
    }

    const { db } = this.ctx;
    const config = this.config.get();
    const jobs = listJobs(db);
    const byKey = new Map(jobs.map((job) => [job.key, job]));
    const repos = Map.groupBy(jobs, (job) => job.repoPath);
    const edges = listDependencies(db);
    const candidates: Job[] = [];

    for (const [repoPath, repoJobs] of repos) {
      const repoSlots = resolveRepoConfig(config, repoPath).concurrency - countRunning(repoJobs);
      const graph = graphFor(repoJobs, byKey, edges);
      const byId = new Map(repoJobs.map((job) => [job.id, job]));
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

      for (const [id, update] of waitingUpdates(graph, states)) {
        updateJob(db, (byId.get(id) as Job).key, update);
        states.set(id, { ...(states.get(id) as SchedulableJob), ...update });
      }

      for (const id of jobsToStart(graph, states, repoSlots)) {
        candidates.push(byId.get(id) as Job);
      }
    }

    for (const job of prioritize(candidates, config.concurrency - countRunning(jobs))) {
      launch(this.ctx, job.key, config, () => this.threads.wake());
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

  reconcile(): void {
    const { db } = this.ctx;

    for (const job of listJobs(db)) {
      if (job.state !== "running") {
        continue;
      }

      if (this.ctx.runners[job.runner] === undefined) {
        fail(this.ctx, job.key, latestRun(db, job.key), unavailableRunnerReason(job.runner));
      } else if (job.threadId === null) {
        recoverLaunch(this.ctx, job, () => this.threads.wake());
      }
    }

    this.schedule();
    this.watcher.poll();
    void this.threads.poll();
  }

  async close(): Promise<void> {
    this.closed = true;
    clearTimeout(this.handOffTimer);
    await Promise.all([
      this.watcher.close(),
      this.threads.close(),
      this.handOffCheck,
      this.ctx.launches.drain(),
      this.followups.close(),
    ]);
  }
}

function countRunning(jobs: Job[]): number {
  return jobs.filter((job) => job.state === "running").length;
}
