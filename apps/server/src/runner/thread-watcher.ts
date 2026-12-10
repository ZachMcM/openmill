import type { JobState } from "@openmill/core";
import type { Job } from "@openmill/db";
import type { Runner, ThreadState } from "./types.ts";

const THREAD_POLL_MS = 2_500;
const IDLE_POLL_MS = 60_000;

const THREAD_STATES: readonly JobState[] = [
  "running",
  "needs_input",
  "awaiting_push",
  "done",
  "failed",
];

const ACTIVE_STATES: readonly JobState[] = ["running", "needs_input", "awaiting_push"];

// thread list leaves out pendingRequestCount and activeRunId, so these states read the full thread.
const SHOWN_STATES: readonly JobState[] = ["running", "needs_input"];

export type TrackedJob = Job & { threadId: string };

export interface ThreadWatcherOptions {
  runner: Runner;
  jobs: () => TrackedJob[];
  onThread: (job: TrackedJob, thread: ThreadState) => Promise<void>;
  log: (message: string) => void;
}

export function isTracked(job: Job): job is TrackedJob {
  return job.threadId !== null && THREAD_STATES.includes(job.state as JobState);
}

// done and failed jobs only change when someone picks the thread up by hand, so they poll slowly.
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
      : Math.min(...tracked.map((job) => this.idleDue(job.repoPath))) - Date.now();

    this.timer = setTimeout(() => void this.poll(), Math.max(THREAD_POLL_MS, delay));
  }

  private idleDue(repoPath: string): number {
    return (this.polledAt.get(repoPath) ?? -Infinity) + IDLE_POLL_MS;
  }

  private async sweep(): Promise<void> {
    const { runner, jobs, onThread, log } = this.options;
    const tracked = jobs();
    const repos = Map.groupBy(tracked, (job) => job.repoPath);

    for (const repoPath of this.polledAt.keys()) {
      if (!repos.has(repoPath)) {
        this.polledAt.delete(repoPath);
      }
    }

    for (const [repoPath, repoJobs] of repos) {
      if (!repoJobs.some(isActive) && Date.now() < this.idleDue(repoPath)) {
        continue;
      }

      this.polledAt.set(repoPath, Date.now());

      const listed = await runner.list(repoPath).catch((error: unknown) => {
        log(`t3 thread list for ${repoPath} failed: ${String(error)}`);

        return [];
      });
      const threads = new Map(listed.map((thread) => [thread.threadId, thread]));

      for (const job of repoJobs) {
        const thread = await this.read(job, threads.get(job.threadId));

        if (!thread) {
          continue;
        }

        const seen = `${job.state} ${JSON.stringify(thread)}`;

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
    job: TrackedJob,
    listed: ThreadState | undefined,
  ): Promise<ThreadState | undefined> {
    if (listed && !SHOWN_STATES.includes(job.state as JobState)) {
      return listed;
    }

    return this.options.runner.show(job.threadId).catch((error: unknown) => {
      this.options.log(`t3 thread show ${job.threadId} failed: ${String(error)}`);

      return listed;
    });
  }
}
