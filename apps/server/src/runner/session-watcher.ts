import type { JobState, RecordedRunner } from "@openmill/core";
import { listJobs, type Db, type Job } from "@openmill/db";
import {
  justWentIdle,
  type Runner,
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

// A done job's leftover question holds up its follow-ups, so a failed try at clearing it is repeated.
function isRechecked(job: Job): boolean {
  return (
    RECHECKED_STATES.includes(job.state as JobState) ||
    (job.state === "done" && job.pendingInputReason !== null)
  );
}

export type TrackedJob = Job & { threadId: string };

export interface SessionWatcherOptions {
  db: Db;
  runners: Runners;
  onSession: (job: TrackedJob, session: SessionLookup) => Promise<void>;
  // When to check an unchanged session again because a time limit passes. Must be after now.
  recheckAt: (job: TrackedJob, session: SessionState, now: number) => number | undefined;
  log: (message: string) => void;
}

interface GroupCheck {
  startedAt: number;
  failed: boolean;
  recheckAt: number;
}

export function isTracked(job: Job): job is TrackedJob {
  return job.threadId !== null && TRACKED_STATES.includes(job.state as JobState);
}

// Jobs in a repo are checked together. An active job can lead to a restack of the done ones, which
// must not miss a turn on them.
function pollKey(job: TrackedJob): string {
  return `${job.runner} ${job.repoPath}`;
}

// done jobs only change when someone picks the session up by hand, so they poll slowly.
function isActive(job: Job): boolean {
  return ACTIVE_STATES.includes(job.state as JobState);
}

export class SessionWatcher {
  private timer: NodeJS.Timeout | undefined;
  private polling: Promise<void> | undefined;
  private closed = false;
  private woken = false;
  private readonly changed = new Set<RecordedRunner>();
  private readonly watches = new Map<RecordedRunner, () => void>();
  private readonly connected = new Set<RecordedRunner>();
  private readonly seen = new Map<number, string>();
  private readonly checks = new Map<string, GroupCheck & { finishedAt: number }>();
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
        : Math.min(...Array.from(Map.groupBy(tracked, pollKey), (group) => this.dueAt(...group)));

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

  private dueAt(key: string, group: TrackedJob[]): number {
    const check = this.checks.get(key);

    if (!check) {
      return 0;
    }

    const { startedAt, finishedAt, failed, recheckAt } = check;

    if (!failed && group.some((job) => this.connected.has(job.runner))) {
      return Math.min(finishedAt + BACKUP_POLL_MS, recheckAt);
    }

    const next = finishedAt + ACTIVE_POLL_MS;

    return group.some(isActive) ? next : Math.max(next, startedAt + IDLE_POLL_MS);
  }

  private async sweep(): Promise<void> {
    const { woken } = this;
    const changed = new Set(this.changed);

    this.woken = false;
    this.changed.clear();

    const tracked = this.trackedJobs();
    const groups = Map.groupBy(tracked, pollKey);
    const checked = new Map<string, GroupCheck>();

    for (const key of this.checks.keys()) {
      if (!groups.has(key)) {
        this.checks.delete(key);
      }
    }

    for (const [key, group] of groups) {
      const requested =
        (woken && group.some(isActive)) || group.some((job) => changed.has(job.runner));

      if (requested || Date.now() >= this.dueAt(key, group)) {
        checked.set(key, await this.checkGroup(group as [TrackedJob, ...TrackedJob[]]));
      }
    }

    // Groups checked together stay due together.
    const finishedAt = Date.now();

    for (const [key, check] of checked) {
      this.checks.set(key, { ...check, finishedAt });
    }

    const keys = new Set(tracked.map((job) => job.key));

    for (const key of this.seen.keys()) {
      if (!keys.has(key)) {
        this.seen.delete(key);
      }
    }
  }

  private async checkGroup(group: [TrackedJob, ...TrackedJob[]]): Promise<GroupCheck> {
    const { runners, onSession, log } = this.options;
    const runner = runners[group[0].runner] as Runner;
    const startedAt = Date.now();
    let failed = false;
    let recheckAt = Infinity;

    for (const job of group) {
      const session = await runner.show(job.threadId).catch((error: unknown) => {
        log(`reading session ${job.threadId} of ${job.id} failed: ${String(error)}`);

        return undefined;
      });

      if (!session) {
        failed = true;
        continue;
      }

      const now = Date.now();
      const idling = session !== "gone" && justWentIdle(session, now);
      const seen = `${job.state} ${idling} ${JSON.stringify(session)}`;

      if (isRechecked(job) || this.seen.get(job.key) !== seen) {
        this.seen.set(job.key, seen);
        await onSession(job, session).catch((error: unknown) => {
          failed = true;
          log(`handling session ${job.threadId} of ${job.id} failed: ${String(error)}`);
        });
      }

      if (session !== "gone") {
        recheckAt = Math.min(recheckAt, this.options.recheckAt(job, session, now) ?? Infinity);
      }
    }

    return { startedAt, failed, recheckAt };
  }
}
