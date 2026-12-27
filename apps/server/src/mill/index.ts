import { iconPath } from "@openmill/assets";
import {
  jobsToStart,
  resolvePrompt,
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
  type ConfigKey,
  type JobDetail,
  type JobList,
  type JobListQuery,
  type JobState,
  type OpenResult,
  type Paths,
  type PruneRequest,
  type PruneResult,
  type PromptKind,
  type PromptSource,
  type RepoConfig,
  type RepoConfigKey,
  type ResolvedRepoConfig,
  type RunnerSetRequest,
  type SchedulableJob,
} from "@openmill/core";
import { latestRun, listDependencies, listJobs, updateJob, type Db, type Job } from "@openmill/db";
import type { GitHub } from "../github/client.ts";
import { PrWatcher } from "../github/watcher.ts";
import { ApiError } from "../http/validate.ts";
import { createNotify } from "../notifier/index.ts";
import { ThreadWatcher, isTracked } from "../runner/thread-watcher.ts";
import type { Runners } from "../runner/types.ts";
import {
  writeConfigValue,
  writePromptOverride,
  writeRepoConfigValue,
  writeSetupFields,
} from "../sys/config-store.ts";
import { createEventBus, type EventBus } from "../sys/events.ts";
import { gitRoot } from "../sys/git.ts";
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
import { runnerFor, runnerLabel, unavailableRunnerReason, type MillContext } from "./context.ts";
import { followUp } from "./followups.ts";
import { fail } from "./lifecycle.ts";
import { applyMergeable, applyPrEvents } from "./pr-events.ts";
import { savePrTitle } from "./pr-title.ts";
import { pruneJobs } from "./prune.ts";
import { graphFor, launch } from "./session.ts";
import { applyGoneSession, applyThread } from "./threads.ts";
import { recheckAt } from "./turns.ts";

const HAND_OFF_CHECK_MS = 60_000;

export interface MillOptions {
  db: Db;
  paths: Paths;
  config: Config;
  runners: Runners;
  github: GitHub;
  log?: (message: string) => void;
  debug?: (message: string) => void;
}

export class Mill {
  private readonly ctx: MillContext;
  private readonly watcher: PrWatcher;
  private readonly threads: ThreadWatcher;
  private readonly events: EventBus;
  private readonly handOffCheckedAt = new Map<number, number>();
  private handOffTimer: NodeJS.Timeout | undefined;
  private handOffCheck: Promise<void> | undefined;
  private closed = false;

  constructor({ log = () => {}, debug = () => {}, ...options }: MillOptions) {
    this.events = createEventBus(log);
    this.ctx = {
      ...options,
      log,
      debug,
      notifier: createNotify({ log, notifierApp: options.paths.notifierApp, iconPath }),
      preparing: new Set(),
      launches: new Set(),
      followups: new Set(),
      staleHeads: new Map(),
      schedule: () => this.schedule(),
      emitChange: () => this.events.emit(),
      refresh: (job) => this.watcher.refresh(job),
      wakeThreads: () => this.threads.wake(),
    };
    this.threads = new ThreadWatcher({
      runnerFor: (job) => runnerFor(this.ctx, job),
      jobs: () =>
        listJobs(this.ctx.db)
          .filter(isTracked)
          .filter((job) => options.runners[job.runner] !== undefined),
      onThread: async (job, thread) => {
        if (thread === "gone") {
          await applyGoneSession(this.ctx, job.key, job.threadId);
        } else {
          await applyThread(this.ctx, job.key, thread);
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
      config: () => this.ctx.config,
      onChange: (job, events, observation) => {
        applyPrEvents(this.ctx, job.key, events, observation);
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
    return suggestJobId(this.ctx, await repoRoot(repo), target);
  }

  add(request: AddRequest): Promise<AddResult> {
    return addJob(this.ctx, request);
  }

  addBatch(request: AddBatchRequest): Promise<AddBatchResult> {
    return addBatch(this.ctx, request);
  }

  adopt(request: AdoptRequest): Promise<AdoptResult> {
    return adoptJob(this.ctx, request);
  }

  list(query: JobListQuery): Promise<JobList> {
    this.checkHandOffs();

    return listJobsView(this.ctx, query);
  }

  view(query: JobListQuery): Promise<JobList> {
    return listJobsView(this.ctx, query);
  }

  resolve(id: string, repo?: string): Promise<Job> {
    return resolveJob(this.ctx, id, repo);
  }

  show(job: Job): JobDetail {
    return showJob(this.ctx, job);
  }

  open(job: Job): Promise<OpenResult> {
    return openJob(this.ctx, job);
  }

  cancel(job: Job): Promise<CancelResult> {
    return cancelJob(this.ctx, job);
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
    const result = await pruneJobs(this.ctx, filter, dryRun);

    this.schedule();

    return result;
  }

  subscribe(listener: () => void): () => void {
    return this.events.subscribe(listener);
  }

  getConfig(): Config {
    return this.ctx.config;
  }

  async setConfig(
    key: ConfigKey,
    value: Config[ConfigKey] | undefined,
  ): Promise<{ config: Config }> {
    this.ctx.config = await writeConfigValue(this.ctx.paths.config, key, value);

    this.schedule();

    return { config: this.ctx.config };
  }

  async setRunner({ allowMissing, ...choice }: RunnerSetRequest): Promise<{ config: Config }> {
    if (!allowMissing) {
      const ready = await runnerFor(this.ctx, choice).ready();

      if (!ready.ok) {
        throw new ApiError(
          409,
          `the openmill server can't use this runner: ${ready.reason}. If you just installed it, run openmill server stop and try again.`,
        );
      }
    }

    this.ctx.config = await writeSetupFields(this.ctx.paths.config, choice);

    return { config: this.ctx.config };
  }

  async getRepoConfig(
    repo: string,
  ): Promise<{ path: string; overrides: RepoConfig; resolved: ResolvedRepoConfig }> {
    const path = await repoRoot(repo);

    return {
      path,
      overrides: this.ctx.config.repos?.[path] ?? {},
      resolved: resolveRepoConfig(this.ctx.config, path),
    };
  }

  async setRepoConfig(
    repo: string,
    key: RepoConfigKey,
    value: RepoConfig[RepoConfigKey],
  ): Promise<{ config: Config }> {
    const path = await repoRoot(repo);

    this.ctx.config = await writeRepoConfigValue(this.ctx.paths.config, path, key, value);

    this.schedule();

    return { config: this.ctx.config };
  }

  async getPrompt(
    kind: PromptKind,
    repo?: string,
  ): Promise<{ kind: PromptKind; text: string; source: PromptSource }> {
    const path = repo === undefined ? undefined : await repoRoot(repo);

    return { kind, ...resolvePrompt(this.ctx.config, kind, path) };
  }

  async setPrompt(
    kind: PromptKind,
    value: string | undefined,
    repo?: string,
  ): Promise<{ kind: PromptKind; text: string; source: PromptSource }> {
    const path = repo === undefined ? undefined : await repoRoot(repo);

    this.ctx.config = await writePromptOverride(this.ctx.paths.config, kind, value, path);

    return { kind, ...resolvePrompt(this.ctx.config, kind, path) };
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
    const jobs = listJobs(db);
    const byKey = new Map(jobs.map((job) => [job.key, job]));
    const repos = Map.groupBy(jobs, (job) => job.repoPath);
    const edges = listDependencies(db);
    const starts: number[] = [];
    let slots = this.ctx.config.concurrency - countRunning(jobs);

    for (const [repoPath, repoJobs] of repos) {
      const repoSlots =
        resolveRepoConfig(this.ctx.config, repoPath).concurrency - countRunning(repoJobs);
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

      for (const id of jobsToStart(graph, states, Math.max(0, Math.min(slots, repoSlots)))) {
        starts.push((byId.get(id) as Job).key);
        slots -= 1;
      }
    }

    for (const key of starts) {
      launch(this.ctx, key);
    }

    followUp(this.ctx);
    this.watcher.wake();
    this.scheduleHandOffCheck(jobs);
    this.events.emit();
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
        fail(
          this.ctx,
          job.key,
          latestRun(db, job.key),
          `openmill stopped before ${runnerLabel(this.ctx, job)} started the thread`,
        );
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
      Promise.allSettled(this.ctx.launches),
      Promise.allSettled(this.ctx.followups),
    ]);
  }
}

async function repoRoot(repo: string): Promise<string> {
  try {
    return await gitRoot(repo);
  } catch {
    throw new ApiError(400, `${repo} is not inside a git repository`);
  }
}

function countRunning(jobs: Job[]): number {
  return jobs.filter((job) => job.state === "running").length;
}
