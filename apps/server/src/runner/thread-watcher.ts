import type { JobState } from "@openmill/core";
import type { Job } from "@openmill/db";
import { justWentIdle, type Runner, type ThreadLookup, type ThreadState } from "./types.ts";

const THREAD_POLL_MS = 2_500;
const IDLE_POLL_MS = 15_000;

const THREAD_STATES: readonly JobState[] = [
  "running",
  "needs_input",
  "awaiting_push",
  "done",
  "failed",
];

const ACTIVE_STATES: readonly JobState[] = ["running", "needs_input", "awaiting_push", "failed"];

// thread list leaves out pendingRequestCount and activeRunId, so these states read the full thread.
const SHOWN_STATES: readonly JobState[] = ["running", "needs_input"];

export type TrackedJob = Job & { threadId: string };

export interface ThreadWatcherOptions {
  runnerFor: (job: TrackedJob) => Runner;
  jobs: () => TrackedJob[];
  onThread: (job: TrackedJob, thread: ThreadState | "gone") => Promise<void>;
  log: (message: string) => void;
}

export function isTracked(job: Job): job is TrackedJob {
  return job.threadId !== null && THREAD_STATES.includes(job.state as JobState);
}

function pollKey(job: TrackedJob): string {
  return `${job.runner} ${job.repoPath}`;
}

// done jobs only change when someone picks the thread up by hand, so they poll slowly.
function isActive(job: Job): boolean {
  return ACTIVE_STATES.includes(job.state as JobState);
}

export class ThreadWatcher {
  private timer: NodeJS.Timeout | undefined;
  private polling: Promise<void> | undefined;
  private closed = false;
  private readonly seen = new Map<number, string>();
  private readonly polledAt = new Map<string, number>();
  private readonly options: ThreadWatcherOptions;

  constructor(options: ThreadWatcherOptions) {
    this.options = options;
  }

  wake(): void {
    if (this.closed || this.polling || this.options.jobs().length === 0) {
      return;
    }

    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.poll(), 0);
  }

  poll(): Promise<void> {
    if (this.closed) {
      return Promise.resolve();
    }

    clearTimeout(this.timer);
    this.timer = undefined;
    this.polling ??= this.sweep().finally(() => {
      this.polling = undefined;
      this.scheduleNext();
    });

    return this.polling;
  }

  async close(): Promise<void> {
    this.closed = true;
    clearTimeout(this.timer);
    await this.polling;
  }

  private scheduleNext(): void {
    const tracked = this.options.jobs();

    if (this.closed || tracked.length === 0) {
      return;
    }

    const delay = tracked.some(isActive)
      ? THREAD_POLL_MS
      : Math.min(...tracked.map((job) => this.idleDue(pollKey(job)))) - Date.now();

    this.timer = setTimeout(() => void this.poll(), Math.max(THREAD_POLL_MS, delay));
  }

  private idleDue(key: string): number {
    return (this.polledAt.get(key) ?? -Infinity) + IDLE_POLL_MS;
  }

  private async sweep(): Promise<void> {
    const { runnerFor, jobs, onThread, log } = this.options;
    const tracked = jobs();
    const groups = Map.groupBy(tracked, pollKey);

    for (const key of this.polledAt.keys()) {
      if (!groups.has(key)) {
        this.polledAt.delete(key);
      }
    }

    for (const [key, group] of groups) {
      if (!group.some(isActive) && Date.now() < this.idleDue(key)) {
        continue;
      }

      this.polledAt.set(key, Date.now());

      const [first] = group as [TrackedJob, ...TrackedJob[]];
      const { repoPath } = first;
      const runner = runnerFor(first);

      const listed = await runner.list(repoPath).catch((error: unknown) => {
        log(`${runner.displayName} thread list for ${repoPath} failed: ${String(error)}`);

        return [];
      });
      const threads = new Map(listed.map((thread) => [thread.threadId, thread]));

      for (const job of group) {
        const thread = await this.read(runner, job, threads.get(job.threadId));

        if (!thread) {
          continue;
        }

        const idling = thread !== "gone" && justWentIdle(thread, Date.now());
        const seen = `${job.state} ${idling} ${JSON.stringify(thread)}`;

        if (
          job.state !== "running" &&
          job.state !== "awaiting_push" &&
          this.seen.get(job.key) === seen
        ) {
          continue;
        }

        this.seen.set(job.key, seen);
        await onThread(job, thread).catch((error: unknown) =>
          log(`handling thread ${job.threadId} of ${job.id} failed: ${String(error)}`),
        );
      }
    }

    const keys = new Set(tracked.map((job) => job.key));

    for (const key of this.seen.keys()) {
      if (!keys.has(key)) {
        this.seen.delete(key);
      }
    }
  }

  private async read(
    runner: Runner,
    job: TrackedJob,
    listed: ThreadState | undefined,
  ): Promise<ThreadLookup> {
    if (listed && !SHOWN_STATES.includes(job.state as JobState)) {
      return listed;
    }

    return runner.show(job.threadId).catch((error: unknown) => {
      this.options.log(
        `${runner.displayName} thread show ${job.threadId} failed: ${String(error)}`,
      );

      return listed;
    });
  }
}
