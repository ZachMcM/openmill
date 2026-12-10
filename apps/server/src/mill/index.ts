import { iconPath } from "@openmill/assets";
import {
  jobsToStart,
  resolvePrompt,
  resolveRepoConfig,
  waitingUpdates,
  type AddAction,
  type AddRequest,
  type CancelResult,
  type Config,
  type ConfigKey,
  type JobDetail,
  type JobList,
  type JobListQuery,
  type JobState,
  type Paths,
  type PromptKind,
  type PromptSource,
  type RepoConfig,
  type RepoConfigKey,
  type ResolvedRepoConfig,
  type SchedulableJob,
} from "@openmill/core";
import { latestRun, listDependencies, listJobs, updateJob, type Db, type Job } from "@openmill/db";
import type { GitHub } from "../github/client.ts";
import { PrWatcher } from "../github/watcher.ts";
import { ApiError } from "../http/validate.ts";
import { createNotify } from "../notifier/index.ts";
import { ThreadWatcher, isTracked } from "../runner/thread-watcher.ts";
import type { Runner } from "../runner/types.ts";
import {
  writeConfigValue,
  writePromptOverride,
  writeRepoConfigValue,
} from "../sys/config-store.ts";
import { createEventBus, type EventBus } from "../sys/events.ts";
import { gitRoot } from "../sys/git.ts";
import {
  cancelJob,
  detectHandFinished,
  listJobsView,
  openJob,
  requeueJob,
  resolveJob,
  showJob,
} from "./actions.ts";
import { addJob, suggestJobId } from "./add.ts";
import type { MillContext } from "./context.ts";
import { followUp } from "./followups.ts";
import { fail } from "./lifecycle.ts";
import { applyMergeable, applyPrEvents } from "./pr-events.ts";
import { graphFor, launch } from "./session.ts";
import { applyThread } from "./threads.ts";

export interface MillOptions {
  db: Db;
  paths: Paths;
  config: Config;
  runner: Runner;
  github: GitHub;
  log?: (message: string) => void;
  debug?: (message: string) => void;
}

export class Mill {
  private readonly ctx: MillContext;
  private readonly watcher: PrWatcher;
  private readonly threads: ThreadWatcher;
  private readonly events: EventBus;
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
      staleHeads: new Map(),
      schedule: () => this.schedule(),
      emitChange: () => this.events.emit(),
      refresh: (job) => this.watcher.refresh(job),
      wakeThreads: () => this.threads.wake(),
    };
    this.threads = new ThreadWatcher({
      runner: options.runner,
      jobs: () => listJobs(this.ctx.db).filter(isTracked),
      onThread: async (job, thread) => {
        await applyThread(this.ctx, job.key, thread);
        this.schedule();
      },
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

  add(request: AddRequest): Promise<{ id: string; action: AddAction }> {
    return addJob(this.ctx, request);
  }

  async list(query: JobListQuery): Promise<JobList> {
    if ((await detectHandFinished(this.ctx, listJobs(this.ctx.db))).size > 0) {
      this.schedule();
    }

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

  open(job: Job): Promise<void> {
    return openJob(this.ctx, job);
  }

  cancel(job: Job): Promise<CancelResult> {
    return cancelJob(this.ctx, job);
  }

  requeue(job: Job): Promise<JobState> {
    return requeueJob(this.ctx, job);
  }

  subscribe(listener: () => void): () => void {
    return this.events.subscribe(listener);
  }

  getConfig(): Config {
    return this.ctx.config;
  }

  async setConfig(key: ConfigKey, value: Config[ConfigKey]): Promise<{ config: Config }> {
    this.ctx.config = await writeConfigValue(this.ctx.paths.config, key, value);

    this.schedule();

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
    this.threads.wake();
    this.events.emit();
  }

  reconcile(): void {
    const { db } = this.ctx;

    for (const job of listJobs(db)) {
      if (job.state === "running" && job.threadId === null) {
        fail(
          this.ctx,
          job.key,
          latestRun(db, job.key),
          "openmill stopped before T3 Code started the thread",
        );
      }
    }

    this.schedule();
    this.watcher.poll();
    void this.threads.poll();
  }

  async close(): Promise<void> {
    this.closed = true;
    await Promise.all([
      this.watcher.close(),
      this.threads.close(),
      Promise.allSettled(this.ctx.launches),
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
