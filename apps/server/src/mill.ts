import { randomBytes } from "node:crypto";
import { iconPath } from "@openmill/assets";
import {
  HAND_OFF_STATES,
  REQUEUEABLE_STATES,
  SESSION_STATES,
  UPDATABLE_STATES,
  canTransition,
  checkGraph,
  deriveFileId,
  fallbackIdPrefix,
  filterJobs,
  jobsToStart,
  nextAvailableId,
  parseTarget,
  resolvePrompt,
  resolveRepoConfig,
  slugify,
  validateJobId,
  waitingUpdates,
  type Config,
  type ConfigKey,
  type JobState,
  type PromptKind,
  type PromptSource,
  type RepoConfig,
  type RepoConfigKey,
  type ResolvedRepoConfig,
  type SchedulableJob,
} from "@openmill/core";
import {
  findJobsById,
  getJob,
  insertJob,
  latestRun,
  latestRuns,
  listDependencies,
  listJobs,
  setDependencies,
  updateJob,
  type Db,
  type Job,
  type NextRunRecord,
  type Run,
} from "@openmill/db";
import type {
  AddAction,
  AddRequest,
  CancelResult,
  JobDetail,
  JobListQuery,
  JobSummary,
} from "./api.ts";
import { writeConfigValue, writePromptOverride, writeRepoConfigValue } from "./config-store.ts";
import { ApiError } from "./errors.ts";
import { createEventBus, type EventBus, type JobList } from "./events.ts";
import { gitRoot, listJobBranchIds } from "./git.ts";
import type { GitHub } from "./github.ts";
import type { MillContext } from "./mill/context.ts";
import { applyMergeable, applyPrEvents, followUp } from "./mill/followups.ts";
import { endRun, fail, findDraft, send, transition } from "./mill/lifecycle.ts";
import { APPROVED_MESSAGE, graphFor, launch, repoGraph } from "./mill/session.ts";
import { applyThread } from "./mill/threads.ts";
import { createNotify } from "./notifier/index.ts";
import { branchName, worktreePath, type Paths } from "./paths.ts";
import type { Runner } from "./runner/types.ts";
import { ThreadWatcher, isTracked } from "./thread-watcher.ts";
import { PrWatcher } from "./watcher.ts";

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
    const repoPath = await this.repoRoot(repo);
    const branchIds = await listJobBranchIds(repoPath);

    return resolveDerivedId(target, undefined, this.jobsById(repoPath), branchIds);
  }

  private jobsById(repoPath: string): Map<string, Job> {
    return new Map(
      listJobs(this.ctx.db)
        .filter((job) => job.repoPath === repoPath)
        .map((job) => [job.id, job]),
    );
  }

  async add(request: AddRequest): Promise<{ id: string; action: AddAction }> {
    const { db, paths } = this.ctx;
    let requestedId: string | undefined;

    if (request.id !== undefined) {
      const validId = validateJobId(request.id);

      if (!validId.ok) {
        throw new ApiError(400, validId.error);
      }

      requestedId = validId.value;
    }

    if (request.target.kind === "none" && !request.interactive) {
      throw new ApiError(400, "a target is required unless interactive mode is enabled");
    }

    if (request.target.kind === "prompt" && request.target.text.trim() === "") {
      throw new ApiError(400, "prompt must not be empty");
    }

    let repoPath: string;

    try {
      repoPath = await gitRoot(request.repo);
    } catch {
      throw new ApiError(400, `${request.repo} is not inside a git repository; pass --repo`);
    }

    const dependsOn = [...new Set(request.dependsOn)];
    const explicitId = request.idSource === "explicit" ? requestedId : undefined;
    const branchIds = explicitId === undefined ? await listJobBranchIds(repoPath) : [];
    const existing = this.jobsById(repoPath);
    const id = explicitId ?? resolveDerivedId(request.target, requestedId, existing, branchIds);
    const job = existing.get(id);
    let action: AddAction;

    if (!job) {
      action = "added";
    } else if (
      UPDATABLE_STATES.includes(job.state as JobState) &&
      job.threadId === null &&
      job.prUrl === null
    ) {
      action = "updated";
    } else if (request.force) {
      if (!canTransition(job.state as JobState, "queued")) {
        throw new ApiError(409, `${id} is ${job.state} and can't be re-queued`);
      }

      action = "requeued";
    } else {
      throw new ApiError(409, `already started: ${id} (${job.state}). Pass --force to re-queue.`);
    }

    const graph = repoGraph(this.ctx, repoPath);

    graph.set(id, dependsOn);

    const check = checkGraph(graph, graph.keys());

    if (!check.ok) {
      throw new ApiError(400, check.error);
    }

    if (job && action === "requeued") {
      const run = latestRun(db, job.key);

      if (run && !run.endedAt && SESSION_STATES.includes(job.state as JobState)) {
        endRun(this.ctx, run, { status: "cancelled", reason: "re-queued with --force" });
      }
    }

    const dependsOnKeys = dependsOn.map((depId) => {
      const depKey = existing.get(depId)?.key;

      if (depKey === undefined) {
        throw new ApiError(400, `${id} depends on unknown job ${depId}`);
      }

      return depKey;
    });
    const fields = {
      targetKind: request.target.kind,
      targetRef: targetRef(request.target),
      interactive: request.interactive,
      ...(request.base ? { requestedBase: request.base } : {}),
      ...(request.provider ? { provider: request.provider } : {}),
      ...(request.model ? { model: request.model } : {}),
      ...(request.effort ? { effort: request.effort } : {}),
    };

    db.transaction((tx) => {
      let jobKey: number;

      if (!job) {
        const row = insertJob(tx, {
          id,
          repoPath,
          branchName: branchName(id),
          worktreePath: worktreePath(paths, repoPath, id),
          ...fields,
        });

        jobKey = row.key;
      } else if (action === "updated") {
        updateJob(tx, job.key, fields);
        jobKey = job.key;
      } else {
        updateJob(tx, job.key, {
          ...fields,
          state: "queued",
          baseBranch: null,
          prBaseBranch: null,
          blockedReason: null,
          prUrl: null,
          threadId: null,
          threadLink: null,
          nextRun: null,
          restack: null,
        });
        jobKey = job.key;
      }

      setDependencies(tx, jobKey, dependsOnKeys);
    });

    this.schedule();

    return { id, action };
  }

  async list(query: JobListQuery): Promise<JobList> {
    if ((await this.detectHandFinished(listJobs(this.ctx.db))).size > 0) {
      this.schedule();
    }

    return this.view(query);
  }

  async view({ since, state, repo, all }: JobListQuery): Promise<JobList> {
    const { db } = this.ctx;
    const repoPath = repo
      ? await gitRoot(repo).catch(() => {
          throw new ApiError(400, `${repo} is not a git repository`);
        })
      : undefined;
    const { jobs, hidden } = filterJobs(listJobs(db), {
      since: since === undefined ? undefined : new Date(since),
      states: state === undefined ? undefined : [state].flat(),
      repo: repoPath,
      all: all === "true",
    });
    const runs = latestRuns(
      db,
      jobs.map((job) => job.key),
    );

    return { jobs: jobs.map((job) => summary(job, runs.get(job.key))), hidden };
  }

  async resolve(id: string, repo?: string): Promise<Job> {
    const matches = findJobsById(this.ctx.db, id);

    if (matches.length === 0) {
      throw new ApiError(404, `no job with id ${id}`);
    }

    if (matches.length === 1) {
      return matches[0] as Job;
    }

    const root = repo ? await gitRoot(repo).catch(() => undefined) : undefined;
    const match = matches.find((job) => job.repoPath === root);

    if (!match) {
      const repos = matches.map((job) => job.repoPath).join(", ");

      throw new ApiError(
        409,
        `${id} exists in several repos (${repos}); run the command inside one or pass --repo`,
      );
    }

    return match;
  }

  show(job: Job): JobDetail {
    const run = latestRun(this.ctx.db, job.key);
    const current = getJob(this.ctx.db, job.key) ?? job;
    const byKey = new Map(listJobs(this.ctx.db).map((item) => [item.key, item.id]));
    const dependsOn = listDependencies(this.ctx.db)
      .filter(([jobKey]) => jobKey === current.key)
      .map(([, depKey]) => byKey.get(depKey))
      .filter((depId): depId is string => depId !== undefined);

    return {
      ...summary(current, run),
      targetKind: current.targetKind,
      targetRef: current.targetRef,
      interactive: current.interactive,
      dependsOn,
      branch: current.branchName,
      worktree: current.worktreePath,
      prBaseBranch: current.prBaseBranch,
      provider: run?.provider ?? current.provider,
      model: run?.model ?? current.model,
      effort: run?.effort ?? current.effort,
      lastResult: run?.result ?? null,
    };
  }

  async open(job: Job): Promise<void> {
    const link =
      job.threadLink ??
      (job.threadId ? (await this.ctx.runner.show(job.threadId))?.link : undefined);

    if (!link) {
      throw new ApiError(409, `${job.id} has no T3 Code thread yet`);
    }

    await this.ctx.runner.open(link);
  }

  async cancel(job: Job): Promise<CancelResult> {
    if (!canTransition(job.state as JobState, "cancelled")) {
      throw new ApiError(409, `${job.id} is ${job.state} and can't be cancelled`);
    }

    const thread = job.threadId
      ? await this.ctx.runner.show(job.threadId).catch(() => undefined)
      : undefined;
    const run = latestRun(this.ctx.db, job.key);

    if (run && !run.endedAt) {
      endRun(this.ctx, run, { status: "cancelled" });
    }

    transition(this.ctx, job.key, { to: "cancelled", fields: { blockedReason: null } });
    this.schedule();

    return {
      state: "cancelled",
      threadId: job.threadId,
      threadLink: job.threadLink,
      stillRunning:
        thread !== undefined && (thread.status === "running" || thread.activeRunId !== null),
    };
  }

  async requeue(job: Job): Promise<JobState> {
    const { db } = this.ctx;

    if ((await this.detectHandFinished([job])).has(job.key)) {
      this.schedule();

      return "done";
    }

    const current = getJob(db, job.key);
    const state = current?.state as JobState | undefined;
    const run = latestRun(db, job.key);

    if (!current || !state || !REQUEUEABLE_STATES.includes(state)) {
      throw new ApiError(
        409,
        `${job.id} is ${state}; only failed, awaiting_push, and needs_input jobs can be requeued`,
      );
    }

    if (state === "needs_input") {
      if (!current.prUrl) {
        throw new ApiError(
          409,
          `${job.id} is waiting for an answer; reply in its T3 Code thread (openmill open ${job.id})`,
        );
      }

      transition(this.ctx, job.key, {
        from: ["needs_input"],
        to: "done",
        fields: { blockedReason: null },
      });
      this.schedule();

      return "done";
    }

    const resume = run && run.kind !== "feature" ? resumeOf(run) : null;
    const nextRun =
      state === "awaiting_push" && resume
        ? { ...resume, gate: "open" as const, message: APPROVED_MESSAGE }
        : resume;

    transition(this.ctx, job.key, {
      from: REQUEUEABLE_STATES,
      to: "queued",
      fields: { blockedReason: null, nextRun },
    });
    this.schedule();

    return "queued";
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
    const path = await this.repoRoot(repo);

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
    const path = await this.repoRoot(repo);

    this.ctx.config = await writeRepoConfigValue(this.ctx.paths.config, path, key, value);

    return { config: this.ctx.config };
  }

  async getPrompt(
    kind: PromptKind,
    repo?: string,
  ): Promise<{ kind: PromptKind; text: string; source: PromptSource }> {
    const path = repo === undefined ? undefined : await this.repoRoot(repo);

    return { kind, ...resolvePrompt(this.ctx.config, kind, path) };
  }

  async setPrompt(
    kind: PromptKind,
    value: string | undefined,
    repo?: string,
  ): Promise<{ kind: PromptKind; text: string; source: PromptSource }> {
    const path = repo === undefined ? undefined : await this.repoRoot(repo);

    this.ctx.config = await writePromptOverride(this.ctx.paths.config, kind, value, path);

    return { kind, ...resolvePrompt(this.ctx.config, kind, path) };
  }

  private async repoRoot(repo: string): Promise<string> {
    try {
      return await gitRoot(repo);
    } catch {
      throw new ApiError(400, `${repo} is not inside a git repository`);
    }
  }

  status(): { pid: number; running: number; queued: number } {
    const jobs = listJobs(this.ctx.db);

    return {
      pid: process.pid,
      running: jobs.filter((job) => job.state === "running").length,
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
    await Promise.all([this.watcher.close(), this.threads.close()]);
  }

  private async detectHandFinished(jobs: Job[]): Promise<Set<number>> {
    const candidates = jobs.filter(
      (job) => job.prUrl === null && HAND_OFF_STATES.includes(job.state as JobState),
    );
    const found = await Promise.all(candidates.map((job) => findDraft(this.ctx, job)));
    const moved = new Set<number>();

    candidates.forEach((job, index) => {
      const prUrl = found[index];

      if (
        prUrl &&
        transition(this.ctx, job.key, {
          from: HAND_OFF_STATES,
          to: "done",
          fields: { prUrl, blockedReason: null },
        })
      ) {
        const run = latestRun(this.ctx.db, job.key);

        if (run && !run.endedAt) {
          endRun(this.ctx, run, { status: "done" });
        }

        moved.add(job.key);
        send(this.ctx, "pr_opened", job.key, null);
      }
    });

    return moved;
  }
}

function derivedBase(target: AddRequest["target"]): string | undefined {
  switch (target.kind) {
    case "none":
      return undefined;
    case "prompt":
      return slugify(target.text);
    case "file":
      return deriveFileId(target.path);
    case "linear":
    case "jira":
    case "notion": {
      const parsed = parseTarget({ target: target.url });

      return parsed.ok ? parsed.value.id : undefined;
    }
  }
}

function matchingJobId(
  target: AddRequest["target"],
  base: string | undefined,
  existing: ReadonlyMap<string, Job>,
): string | undefined {
  if (target.kind !== "file" && target.kind !== "linear" && target.kind !== "jira") {
    return undefined;
  }

  const prefix = base ?? fallbackIdPrefix(target.kind);

  for (const job of existing.values()) {
    if (job.targetKind !== target.kind || job.targetRef === null) {
      continue;
    }

    const suffix = job.id.startsWith(`${prefix}-`) ? job.id.slice(prefix.length + 1) : "";
    const matchesId =
      job.id === prefix ||
      /^(?:[2-9]|[1-9]\d+)$/.test(suffix) ||
      (base === undefined && /^[0-9a-f]{4}$/.test(suffix));

    if (!matchesId) {
      continue;
    }

    if (
      target.kind === "file"
        ? job.targetRef === target.path
        : sameIssue(job.targetRef, target, base)
    ) {
      return job.id;
    }
  }

  return undefined;
}

function sameIssue(
  current: string,
  target: { kind: "linear" | "jira"; url: string },
  base: string | undefined,
): boolean {
  const parsed = parseTarget({ target: current });
  const currentUrl = URL.parse(current);
  const requestedUrl = URL.parse(target.url);

  if (!base || !parsed.ok || parsed.value.id !== base || !currentUrl || !requestedUrl) {
    return false;
  }

  if (target.kind === "linear") {
    return currentUrl.pathname.split("/issue/")[0] === requestedUrl.pathname.split("/issue/")[0];
  }

  return currentUrl.host === requestedUrl.host;
}

function resolveDerivedId(
  target: AddRequest["target"],
  requestedId: string | undefined,
  existing: ReadonlyMap<string, Job>,
  branchIds: string[],
): string {
  const base = derivedBase(target);
  const match = matchingJobId(target, base, existing);

  if (match !== undefined) {
    return match;
  }

  const taken = new Set([...existing.keys(), ...branchIds]);

  if (requestedId !== undefined && !taken.has(requestedId)) {
    return requestedId;
  }

  if (base !== undefined) {
    return nextAvailableId(base, taken);
  }

  const prefix = fallbackIdPrefix(target.kind);

  for (let attempt = 0; attempt < 32; attempt += 1) {
    const candidate = `${prefix}-${randomBytes(2).toString("hex")}`;

    if (!taken.has(candidate)) {
      return candidate;
    }
  }

  return nextAvailableId(prefix, taken);
}

function countRunning(jobs: Job[]): number {
  return jobs.filter((job) => job.state === "running").length;
}

function targetRef(target: AddRequest["target"]): string | null {
  switch (target.kind) {
    case "file":
      return target.path;
    case "linear":
    case "jira":
    case "notion":
      return target.url;
    case "prompt":
      return target.text;
    case "none":
      return null;
  }
}

function summary(job: Job, run: Run | undefined): JobSummary {
  const runReason =
    job.state === "needs_input" || job.state === "failed" ? (run?.result?.reason ?? null) : null;

  return {
    id: job.id,
    repo: job.repoPath,
    state: job.state,
    reason: job.blockedReason ?? runReason,
    threadId: job.threadId,
    threadLink: job.threadLink,
    prUrl: job.prUrl,
    updatedAt: job.updatedAt.getTime(),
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
