import { existsSync } from "node:fs";
import {
  CLEANABLE_STATES,
  DEFAULT_CONFIG,
  HAND_OFF_STATES,
  REQUEUEABLE_STATES,
  SESSION_STATES,
  UPDATABLE_STATES,
  assertTransition,
  canTransition,
  checkGraph,
  filterJobs,
  jobsToStart,
  resolveEffort,
  waitingUpdates,
  type AgentName,
  type Config,
  type ConfigKey,
  type EffortCheck,
  type JobState,
  type SchedulableJob,
  type TerminalName,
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
  updateRun,
  type Db,
  type Job,
  type NextRunRecord,
  type Run,
} from "@openmill/db";
import { APPROVED_MESSAGE, REOPENED_MESSAGE } from "./agent/prompt.ts";
import type { Agent } from "./agent/types.ts";
import type { AddAction, AddRequest, JobDetail, JobListQuery, JobSummary } from "./api.ts";
import { writeConfigValue } from "./config-store.ts";
import { ApiError } from "./errors.ts";
import { createEventBus, type EventBus, type JobList } from "./events.ts";
import { gitRoot } from "./git.ts";
import type { GitHub } from "./github.ts";
import type { MillContext } from "./mill/context.ts";
import { applyMergeable, applyPrEvents, completeFollowup, followUp } from "./mill/followups.ts";
import { followupState, handleHook, settleEditTurn } from "./mill/hooks.ts";
import {
  capturePath,
  closeWindow,
  endRun,
  findDraft,
  finish,
  inEditTurn,
  inSession,
  send,
  terminalFor,
  transition,
} from "./mill/lifecycle.ts";
import { graphFor, launch, reopen, repoGraph } from "./mill/session.ts";
import { createNotify, isWebhookUrl, sendTest } from "./notifier/index.ts";
import { NOTIFIER_LABELS, type NotifierEntry } from "./notifier/types.ts";
import { writeNotifiers } from "./notifier-store.ts";
import { branchName, worktreePath, type Paths } from "./paths.ts";
import type { Terminal, TerminalBlock } from "./terminal/types.ts";
import { PrWatcher } from "./watcher.ts";

export interface MillOptions {
  db: Db;
  paths: Paths;
  config: Config;
  notifiers: NotifierEntry[];
  terminals: Record<TerminalName, Terminal>;
  agents: Record<AgentName, Agent>;
  github: GitHub;
  hookCommand: string[];
  log?: (message: string) => void;
  debug?: (message: string) => void;
}

export class Mill {
  private readonly ctx: MillContext;
  private readonly watcher: PrWatcher;
  private readonly events: EventBus;
  private closed = false;

  constructor({ log = () => {}, debug = () => {}, ...options }: MillOptions) {
    this.events = createEventBus(log);
    this.ctx = {
      ...options,
      log,
      debug,
      notifier: createNotify(log),
      preparing: new Set(),
      staleHeads: new Map(),
      tasklessStops: new Set(),
      schedule: () => this.schedule(),
      emitChange: () => this.events.emit(),
      refresh: (job) => this.watcher.refresh(job),
    };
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

  async add(request: AddRequest): Promise<Array<{ id: string; action: AddAction }>> {
    const { db, paths } = this.ctx;
    let repoPath: string;

    try {
      repoPath = await gitRoot(request.repo);
    } catch {
      throw new ApiError(400, `${request.repo} is not inside a git repository; pass --repo`);
    }

    const ids = new Set<string>();

    for (const doc of request.docs) {
      if (ids.has(doc.id)) {
        throw new ApiError(400, `two docs in the batch share the id ${doc.id}`);
      }

      ids.add(doc.id);
    }

    const existing = new Map(
      listJobs(db)
        .filter((job) => job.repoPath === repoPath)
        .map((job) => [job.id, job]),
    );
    const plan = request.docs.map((doc) => {
      const job = existing.get(doc.id);

      return { doc, job, action: planAction(doc, job, request.force) };
    });
    const rejected = plan.filter((entry) => entry.action === "rejected");

    if (rejected.length > 0) {
      const list = rejected.map((entry) => `${entry.doc.id} (${entry.job?.state})`).join(", ");

      throw new ApiError(409, `already started: ${list}. Pass --force to re-queue.`);
    }

    const graph = repoGraph(this.ctx, repoPath);

    for (const { doc, action } of plan) {
      if (action !== "unchanged") {
        graph.set(doc.id, doc.dependsOn);
      }
    }

    const check = checkGraph(graph, graph.keys());

    if (!check.ok) {
      throw new ApiError(400, check.error);
    }

    const resolved = {
      agent: request.agent ?? this.ctx.config.agent,
      permissionMode: request.permissionMode ?? this.ctx.config.permission_mode,
      terminal: request.terminal ?? this.ctx.config.terminal,
    };
    const superseded: Array<{ job: Job; run: Run }> = [];

    for (const { job, action } of plan) {
      const run = job && action === "requeued" ? latestRun(db, job.key) : undefined;

      if (!job || !run) {
        continue;
      }

      if (SESSION_STATES.includes(job.state as JobState)) {
        await endRun(this.ctx, job, run, { status: "cancelled", reason: "re-queued with --force" });
        superseded.push({ job, run });
      } else if ((job.terminal ?? "rex") !== resolved.terminal) {
        // The next run can only replace windows in its own terminal.
        superseded.push({ job, run });
      }
    }

    const effort = await this.checkEffort({
      ...this.ctx.config,
      agent: resolved.agent,
      model: request.model ?? this.ctx.config.model,
      effort: request.effort ?? this.ctx.config.effort,
    });

    if (!effort.ok) {
      throw new ApiError(400, effort.error);
    }

    db.transaction((tx) => {
      const keys = new Map([...existing].map(([id, job]) => [id, job.key]));
      const touched: Array<{ key: number; dependsOn: string[] }> = [];

      for (const { doc, job, action } of plan) {
        const fields = {
          docPath: doc.path,
          docSnapshot: doc.content,
          projectSnapshot: doc.project?.content ?? null,
          ...(request.base ? { requestedBase: request.base } : {}),
          ...(request.agent ? { agent: request.agent } : {}),
          ...(request.permissionMode ? { permissionMode: request.permissionMode } : {}),
          ...(request.model ? { model: request.model } : {}),
          ...(request.effort ? { effort: request.effort } : {}),
        };

        if (action === "added") {
          const row = insertJob(tx, {
            id: doc.id,
            repoPath,
            branchName: branchName(doc.id),
            worktreePath: worktreePath(paths, repoPath, doc.id),
            ...fields,
            ...resolved,
          });

          keys.set(doc.id, row.key);
          touched.push({ key: row.key, dependsOn: doc.dependsOn });
        } else if (job && action === "updated") {
          updateJob(tx, job.key, fields);
          touched.push({ key: job.key, dependsOn: doc.dependsOn });
        } else if (job && action === "requeued") {
          assertTransition(getJob(tx, job.key)?.state as JobState, "queued");
          updateJob(tx, job.key, {
            ...fields,
            ...resolved,
            state: "queued",
            blockedReason: null,
            prUrl: null,
            sessionId: null,
            nextRun: null,
            restack: null,
          });
          touched.push({ key: job.key, dependsOn: doc.dependsOn });
        }
      }

      for (const { key, dependsOn } of touched) {
        setDependencies(
          tx,
          key,
          dependsOn.map((id) => keys.get(id) as number),
        );
      }
    });

    for (const { job, run } of superseded) {
      await closeWindow(this.ctx, job, run);
    }

    this.schedule();

    return plan.map(({ doc, action }) => ({ id: doc.id, action: action as AddAction }));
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
    const blocks = perTerminal(this.ctx, listBlocks);

    return {
      jobs: await Promise.all(
        jobs.map(async (job) => {
          const run = runs.get(job.key);

          return summary(job, run, await windowClosed(job, run, blocks));
        }),
      ),
      hidden,
    };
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

  async show(job: Job): Promise<JobDetail> {
    const run = latestRun(this.ctx.db, job.key);
    const current = getJob(this.ctx.db, job.key) ?? job;
    const capture = run ? capturePath(this.ctx, current, run) : undefined;
    const closed = await windowClosed(current, run, () =>
      listBlocks(terminalFor(this.ctx, current)),
    );

    return {
      ...summary(current, run, closed),
      branch: current.branchName,
      worktree: current.worktreePath,
      prBaseBranch: current.prBaseBranch,
      window: run?.blockId ? current.id : null,
      transcriptPath: run?.transcriptPath ?? null,
      capturePath: capture && existsSync(capture) ? capture : null,
      lastResult: run?.result ?? null,
    };
  }

  async open(job: Job): Promise<void> {
    const run = latestRun(this.ctx.db, job.key);

    if (!run?.blockId) {
      throw new ApiError(409, `${job.id} has no window`);
    }

    const terminal = terminalFor(this.ctx, job);
    const block = (await terminal.list()).find((other) => other.blockId === run.blockId);

    if (block?.alive) {
      await terminal.focus(block.blockId);

      return;
    }

    if (!REOPENABLE_STATES.includes(job.state as JobState)) {
      throw new ApiError(
        409,
        job.state === "failed"
          ? `${job.id} is failed; run openmill requeue ${job.id}`
          : `${job.id} is ${job.state} and has no session to open`,
      );
    }

    if (!job.sessionId) {
      throw new ApiError(
        409,
        `${job.id}'s session id was never recorded, so it can't be resumed; run openmill requeue ${job.id} to start it fresh`,
      );
    }

    const message = job.state === "running" ? REOPENED_MESSAGE : undefined;

    await terminal.focus(await reopen(this.ctx, job, run, message, block?.blockId));
  }

  async cancel(job: Job): Promise<JobState> {
    if (!canTransition(job.state as JobState, "cancelled")) {
      throw new ApiError(409, `${job.id} is ${job.state} and can't be cancelled`);
    }

    const run = latestRun(this.ctx.db, job.key);

    if (run) {
      await endRun(this.ctx, job, run, { status: "cancelled" });
    }

    transition(this.ctx, job.key, { to: "cancelled", fields: { blockedReason: null } });

    if (run) {
      await closeWindow(this.ctx, job, run);
    }

    this.schedule();

    return "cancelled";
  }

  async clean(): Promise<number> {
    const { db } = this.ctx;
    const blocks = perTerminal(this.ctx, (terminal) => terminal.list());
    const jobs = listJobs(db).filter((job) => CLEANABLE_STATES.includes(job.state as JobState));
    const runs = latestRuns(
      db,
      jobs.map((job) => job.key),
    );
    let closed = 0;

    for (const job of jobs) {
      const run = runs.get(job.key);

      if (run?.blockId && (await blocks(job)).some((block) => block.blockId === run.blockId)) {
        await endRun(this.ctx, job, run, run.result ?? { status: "done" });
        await closeWindow(this.ctx, job, run);
        closed += 1;
      }
    }

    return closed;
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

    if (
      state === "running" &&
      current &&
      run &&
      (await windowClosed(current, run, () => listBlocks(terminalFor(this.ctx, current))))
    ) {
      if (
        transition(this.ctx, job.key, {
          from: ["running"],
          to: "queued",
          fields: { blockedReason: null, nextRun: null, sessionId: null },
        })
      ) {
        await endRun(this.ctx, current, run, {
          status: "failed",
          reason: "requeued after its window closed",
        });
      }

      this.schedule();

      return "queued";
    }

    if (!current || !state || !REQUEUEABLE_STATES.includes(state)) {
      throw new ApiError(
        409,
        `${job.id} is ${state}; only failed, awaiting_push, and needs_input jobs, and running jobs whose window closed, can be requeued`,
      );
    }

    if (state === "needs_input") {
      if (!current.prUrl) {
        throw new ApiError(409, `${job.id} is waiting for an answer; run openmill open ${job.id}`);
      }

      if (run) {
        updateRun(db, run.id, { busy: false });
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

  async hook(runId: number, event: string, payload: unknown): Promise<unknown> {
    const { reply, type } = await handleHook(this.ctx, runId, event, payload);

    // Tool-use hooks fire on every agent tool call, and neither they, permission waits, nor
    // session starts change job state.
    if (type && type !== "tool_use" && type !== "permission_wait" && type !== "session_start") {
      this.schedule();
    }

    return reply;
  }

  subscribe(listener: () => void): () => void {
    return this.events.subscribe(listener);
  }

  getConfig(): Config {
    return this.ctx.config;
  }

  async setConfig(
    key: ConfigKey,
    value: Config[ConfigKey],
  ): Promise<{ config: Config; note?: string }> {
    let note: string | undefined;

    if (key === "agent" || key === "model" || key === "effort") {
      const check = await this.checkEffort({
        ...this.ctx.config,
        [key]: value ?? DEFAULT_CONFIG[key],
      });

      if (!check.ok && key === "effort") {
        throw new ApiError(400, check.error);
      }

      if (!check.ok) {
        await writeConfigValue(this.ctx.paths.config, "effort", check.fallback);
        note = `effort reset to ${check.fallback} for ${check.model}`;
      }
    }

    this.ctx.config = await writeConfigValue(this.ctx.paths.config, key, value);

    this.schedule();

    return { config: this.ctx.config, note };
  }

  private async checkEffort(config: Config): Promise<EffortCheck> {
    const catalog = await this.ctx.agents[config.agent]?.catalog().catch(() => undefined);

    return resolveEffort(config.agent, config.model, config.effort, catalog);
  }

  listNotifiers(): NotifierEntry[] {
    return this.ctx.notifiers;
  }

  async addNotifier(entry: NotifierEntry): Promise<NotifierEntry[]> {
    if (this.ctx.notifiers.some((other) => other.name === entry.name)) {
      throw new ApiError(400, `notifier ${entry.name} already exists`);
    }

    if (!isWebhookUrl(entry.type, entry.url)) {
      throw new ApiError(
        400,
        `that doesn't look like a ${NOTIFIER_LABELS[entry.type]} webhook URL`,
      );
    }

    return this.saveNotifiers([...this.ctx.notifiers, entry]);
  }

  async removeNotifier(name: string): Promise<NotifierEntry[]> {
    this.findNotifier(name);

    return this.saveNotifiers(this.ctx.notifiers.filter((entry) => entry.name !== name));
  }

  async testNotifiers(
    name?: string,
  ): Promise<Array<{ name: string; ok: boolean; error?: string }>> {
    const entries = name === undefined ? this.ctx.notifiers : [this.findNotifier(name)];

    return Promise.all(
      entries.map(async (entry) => {
        try {
          await sendTest(entry);

          return { name: entry.name, ok: true };
        } catch (error) {
          return { name: entry.name, ok: false, error: (error as Error).message };
        }
      }),
    );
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
    let slots = this.ctx.config.concurrency - jobs.filter((job) => job.state === "running").length;

    for (const repoJobs of repos.values()) {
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

      for (const id of jobsToStart(graph, states, Math.max(0, slots))) {
        starts.push((byId.get(id) as Job).key);
        slots -= 1;
      }
    }

    for (const key of starts) {
      launch(this.ctx, key);
    }

    followUp(this.ctx);
    this.watcher.wake();
    this.events.emit();
  }

  async reconcile(): Promise<void> {
    const { db } = this.ctx;
    const jobs = listJobs(db).filter((job) => inSession(job));

    await Promise.all(
      jobs.map(async (job) => {
        const run = latestRun(db, job.key);

        if (run && inEditTurn(job, run)) {
          await settleEditTurn(this.ctx, job, run);
        } else if (run && run.kind !== "feature") {
          if ((await followupState(this.ctx, job, run)) === "done") {
            await completeFollowup(this.ctx, job.key, run);
          }
        } else {
          const prUrl = await findDraft(this.ctx, job);

          if (prUrl) {
            finish(this.ctx, job.key, prUrl);
          }
        }
      }),
    );

    this.schedule();
    this.watcher.poll();
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.watcher.close();
  }

  private findNotifier(name: string): NotifierEntry {
    const entry = this.ctx.notifiers.find((other) => other.name === name);

    if (!entry) {
      throw new ApiError(404, `no notifier named ${name}`);
    }

    return entry;
  }

  private async saveNotifiers(entries: NotifierEntry[]): Promise<NotifierEntry[]> {
    await writeNotifiers(this.ctx.paths.notifiers, entries);
    this.ctx.notifiers = entries;

    return entries;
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
        moved.add(job.key);
        send(this.ctx, "pr_opened", job.key, null);
      }
    });

    return moved;
  }
}

type PlannedAction = AddAction | "rejected";

function perTerminal<T>(
  ctx: MillContext,
  list: (terminal: Terminal) => Promise<T>,
): (job: Job) => Promise<T> {
  const results = new Map<Terminal, Promise<T>>();

  return (job) => {
    const terminal = terminalFor(ctx, job);
    const result = results.get(terminal) ?? list(terminal);

    results.set(terminal, result);

    return result;
  };
}

function planAction(
  doc: AddRequest["docs"][number],
  job: Job | undefined,
  force: boolean,
): PlannedAction {
  if (!job) {
    return "added";
  }

  if (!doc.explicit) {
    return "unchanged";
  }

  if (UPDATABLE_STATES.includes(job.state as JobState)) {
    return "updated";
  }

  if (force && canTransition(job.state as JobState, "queued")) {
    return "requeued";
  }

  return "rejected";
}

const REOPENABLE_STATES: readonly JobState[] = ["running", "needs_input", "awaiting_push", "done"];

const WINDOWED_STATES: readonly JobState[] = ["running", "needs_input", "awaiting_push"];

async function listBlocks(terminal: Terminal): Promise<TerminalBlock[] | undefined> {
  return terminal.list().catch(() => undefined);
}

async function windowClosed(
  job: Job,
  run: Run | undefined,
  blocks: (job: Job) => Promise<TerminalBlock[] | undefined>,
): Promise<boolean> {
  if (!WINDOWED_STATES.includes(job.state as JobState) || !run?.blockId) {
    return false;
  }

  const listed = await blocks(job);

  return (
    listed !== undefined && !listed.some((block) => block.blockId === run.blockId && block.alive)
  );
}

function summary(job: Job, run: Run | undefined, windowClosed: boolean): JobSummary {
  const runReason =
    job.state === "needs_input" || job.state === "failed" ? (run?.result?.reason ?? null) : null;

  return {
    id: job.id,
    repo: job.repoPath,
    state: job.state,
    reason: job.blockedReason ?? runReason,
    sessionId: job.sessionId,
    prUrl: job.prUrl,
    waitingSince: job.state === "running" ? (run?.waitingSince?.getTime() ?? null) : null,
    windowClosed,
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
