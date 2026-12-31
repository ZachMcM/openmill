import type { JobState, RecordedRunner } from "@openmill/core";
import { listJobs, type Db, type Job } from "@openmill/db";
import {
  justWentIdle,
  runnerFor,
  type Runners,
  type SessionLookup,
  type SessionState,
} from "./types.ts";

const ACTIVE_POLL_MS = 2_500;
const IDLE_POLL_MS = 15_000;

// How often to check sessions whose changes already arrive as events.
const BACKUP_POLL_MS = 30_000;

const TRACKED_STATES: readonly JobState[] = [
  "running",
  "needs_input",
  "awaiting_push",
  "done",
  "failed",
];

const ACTIVE_STATES: readonly JobState[] = ["running", "needs_input", "awaiting_push", "failed"];

// openmill acts on these even when the session reads the same, such as when a time limit passes or
// the user pushes.
const RECHECKED_STATES: readonly JobState[] = ["running", "awaiting_push"];

export type TrackedJob = Job & { threadId: string };

export interface SessionWatcherOptions {
  db: Db;
  runners: Runners;
  onSession: (job: TrackedJob, session: SessionLookup) => Promise<void>;
  // When to check an unchanged session again because a time limit passes. Must be after now.
  recheckAt: (job: TrackedJob, session: SessionState, now: number) => number | undefined;
  log: (message: string) => void;
}

interface Check {
  startedAt: number;
  failed: boolean;
  recheckAt: number;
  // What the last session handed to onSession looked like.
  seen: string | undefined;
}

export function isTracked(job: Job): job is TrackedJob {
  return job.threadId !== null && TRACKED_STATES.includes(job.state as JobState);
}

function isActive(job: Job): boolean {
  return ACTIVE_STATES.includes(job.state as JobState);
}

// done jobs only change when someone picks the session up by hand, so they poll slowly. An active
// job in the same repo can lead to a restack, which must not miss a turn on a done job.
function pollsOften(job: TrackedJob, tracked: TrackedJob[]): boolean {
  return tracked.some((other) => other.repoPath === job.repoPath && isActive(other));
}

export class SessionWatcher {
  private timer: NodeJS.Timeout | undefined;
  private polling: Promise<void> | undefined;
  private closed = false;
  private woken = false;
  private readonly changed = new Set<RecordedRunner>();
  private readonly watches = new Map<RecordedRunner, () => void>();
  private readonly connected = new Set<RecordedRunner>();
  private readonly checks = new Map<number, Check & { finishedAt: number }>();
  private readonly options: SessionWatcherOptions;

  constructor(options: SessionWatcherOptions) {
    this.options = options;
  }

  // Checks every job in repos with an active job, or every job of one runner.
  wake(runner?: RecordedRunner): void {
    if (this.closed) {
      return;
    }

    if (runner) {
      this.changed.add(runner);
    } else {
      this.woken = true;
    }

    if (!this.polling) {
      this.scheduleNext();
    }
  }

  poll(): Promise<void> {
    this.woken = true;

    return this.run();
  }

  async close(): Promise<void> {
    this.closed = true;
    clearTimeout(this.timer);

    for (const stop of this.watches.values()) {
      stop();
    }

    await this.polling;
  }

  private trackedJobs(): TrackedJob[] {
    const { db, runners } = this.options;

    return listJobs(db)
      .filter(isTracked)
      .filter((job) => runners[job.runner] !== undefined);
  }

  private run(): Promise<void> {
    if (this.closed) {
      return Promise.resolve();
    }

    clearTimeout(this.timer);
    this.polling ??= this.sweep().finally(() => {
      this.polling = undefined;
      this.scheduleNext();
    });

    return this.polling;
  }

  private scheduleNext(): void {
    if (this.closed) {
      return;
    }

    const tracked = this.trackedJobs();

    this.syncWatches(tracked);
    clearTimeout(this.timer);

    if (tracked.length === 0) {
      return;
    }

    const due =
      this.woken || this.changed.size > 0
        ? 0
        : Math.min(...tracked.map((job) => this.dueAt(job, tracked)));

    this.timer = setTimeout(() => void this.run(), Math.max(0, due - Date.now()));
  }

  private syncWatches(tracked: TrackedJob[]): void {
    const names = new Set(tracked.map((job) => job.runner));

    for (const [name, stop] of this.watches) {
      if (!names.has(name)) {
        stop();
        this.watches.delete(name);
        this.connected.delete(name);
      }
    }

    for (const name of names) {
      if (this.watches.has(name)) {
        continue;
      }

      const stop = this.options.runners[name]?.watch?.({
        isTracked: (threadId) =>
          this.trackedJobs().some((other) => other.runner === name && other.threadId === threadId),
        onChange: () => this.wake(name),
        onConnection: (connected) => {
          if (connected) {
            this.connected.add(name);
          } else {
            this.connected.delete(name);
          }

          this.wake(name);
        },
        log: this.options.log,
      });

      if (stop) {
        this.watches.set(name, stop);
      }
    }
  }

  private dueAt(job: TrackedJob, tracked: TrackedJob[]): number {
    const check = this.checks.get(job.key);

    if (!check) {
      return 0;
    }

    if (!check.failed && this.connected.has(job.runner)) {
      return Math.min(check.finishedAt + BACKUP_POLL_MS, check.recheckAt);
    }

    const next = check.finishedAt + ACTIVE_POLL_MS;

    // Counts from the start, so a slow check of another job doesn't delay this one.
    return pollsOften(job, tracked) ? next : Math.max(next, check.startedAt + IDLE_POLL_MS);
  }

  private async sweep(): Promise<void> {
    const { woken } = this;
    const changed = new Set(this.changed);

    this.woken = false;
    this.changed.clear();

    const tracked = this.trackedJobs();
    const keys = new Set(tracked.map((job) => job.key));
    const checked = new Map<number, Check>();

    for (const key of this.checks.keys()) {
      if (!keys.has(key)) {
        this.checks.delete(key);
      }
    }

    for (const job of tracked) {
      const requested = (woken && pollsOften(job, tracked)) || changed.has(job.runner);

      if (requested || Date.now() >= this.dueAt(job, tracked)) {
        checked.set(job.key, await this.check(job));
      }
    }

    // Jobs checked together stay due together.
    const finishedAt = Date.now();

    for (const [key, check] of checked) {
      this.checks.set(key, { ...check, finishedAt });
    }
  }

  private async check(job: TrackedJob): Promise<Check> {
    const { runners, onSession, log } = this.options;
    const startedAt = Date.now();
    const last = this.checks.get(job.key)?.seen;
    let session: SessionLookup;

    try {
      session = await runnerFor(runners, job).show(job.threadId);
    } catch (error) {
      log(`reading session ${job.threadId} of ${job.id} failed: ${String(error)}`);

      return { startedAt, failed: true, recheckAt: Infinity, seen: last };
    }

    const now = Date.now();
    const idling = session !== "gone" && justWentIdle(session, now);
    const seen = `${job.state} ${idling} ${JSON.stringify(session)}`;
    let failed = false;

    if (RECHECKED_STATES.includes(job.state as JobState) || seen !== last) {
      await onSession(job, session).catch((error: unknown) => {
        failed = true;
        log(`handling session ${job.threadId} of ${job.id} failed: ${String(error)}`);
      });
    }

    const recheckAt = session === "gone" ? undefined : this.options.recheckAt(job, session, now);

    return { startedAt, failed, recheckAt: recheckAt ?? Infinity, seen };
  }
}
