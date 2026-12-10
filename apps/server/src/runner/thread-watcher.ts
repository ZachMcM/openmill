import type { JobState } from "@openmill/core";
import type { Job } from "@openmill/db";
import type { Runner, ThreadState } from "./types.ts";

const THREAD_POLL_MS = 2_500;

const THREAD_STATES: readonly JobState[] = [
  "running",
  "needs_input",
  "awaiting_push",
  "done",
  "failed",
];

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

export class ThreadWatcher {
  private timer: NodeJS.Timeout | undefined;
  private polling: Promise<void> | undefined;
  private closed = false;
  private readonly seen = new Map<number, string>();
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
    if (!this.closed && this.options.jobs().length > 0) {
      this.timer = setTimeout(() => void this.poll(), THREAD_POLL_MS);
    }
  }

  private async sweep(): Promise<void> {
    const { runner, jobs, onThread, log } = this.options;
    const tracked = jobs();

    for (const [repoPath, repoJobs] of Map.groupBy(tracked, (job) => job.repoPath)) {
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
