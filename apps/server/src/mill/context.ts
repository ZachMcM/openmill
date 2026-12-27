import { prLabel, type Paths, type PrObservation, type RunnerName } from "@openmill/core";
import type { Db, Job, Run } from "@openmill/db";
import type { GitHub } from "../github/client.ts";
import type { Notify } from "../notifier/index.ts";
import type { Runner, Runners, SessionRef } from "../runner/types.ts";
import type { ConfigReader } from "../sys/config-store.ts";

export interface Launch extends Promise<unknown> {
  jobKey: number;
}

export interface MillContext {
  db: Db;
  paths: Paths;
  runners: Runners;
  github: GitHub;
  log: (message: string) => void;
  debug: (message: string) => void;
  notifier: Notify;
  readonly config: ConfigReader;
  preparing: Set<number>;
  launches: Set<Launch>;
  followups: Set<Promise<void>>;
  staleHeads: Map<number, string>;
  schedule: () => void;
  emitChange: () => void;
  refresh: (job: Job) => Promise<PrObservation | undefined>;
  wakeThreads: () => void;
}

export function unavailableRunnerReason(runner: RunnerName): string {
  return `the ${runner} runner isn't available`;
}

export function runnerFor(
  ctx: Pick<MillContext, "runners">,
  { runner }: { runner: RunnerName },
): Runner {
  const found = ctx.runners[runner];

  if (!found) {
    throw new Error(unavailableRunnerReason(runner));
  }

  return found;
}

export function runnerLabel(ctx: MillContext, { runner }: { runner: RunnerName }): string {
  return ctx.runners[runner]?.displayName ?? runner;
}

// While a launch is in flight, the runner may still be creating or replacing the job's session.
export function isLaunching(ctx: MillContext, jobKey: number): boolean {
  return [...ctx.launches].some((launch) => launch.jobKey === jobKey);
}

// Runs a job's launches one at a time, so a follow-up and an open can't both reopen its session.
export function trackLaunch<T>(
  ctx: MillContext,
  jobKey: number,
  task: () => Promise<T>,
): Promise<T> {
  const earlier = [...ctx.launches].filter((launch) => launch.jobKey === jobKey);
  const result = Promise.allSettled(earlier)
    .then(task)
    .finally(() => {
      ctx.launches.delete(launch);
    });
  const launch: Launch = Object.assign(result, { jobKey });

  ctx.launches.add(launch);

  return result;
}

export function sessionRef(job: Job, threadId: string, run: Run | undefined): SessionRef {
  return {
    threadId,
    link: job.threadLink,
    repoPath: job.repoPath,
    worktreePath: job.worktreePath,
    branchName: job.branchName,
    jobId: job.id,
    prLabel: prLabel(job),
    provider: run?.provider ?? job.provider,
    model: run?.model ?? job.model,
    effort: run?.effort ?? job.effort,
    agentSessionId: job.agentSessionId,
    callerSessionId: job.rexSessionId,
  };
}
