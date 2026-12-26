import type { Config, Paths, PrObservation, RunnerName } from "@openmill/core";
import type { Db, Job, Run } from "@openmill/db";
import type { GitHub } from "../github/client.ts";
import type { Notify } from "../notifier/index.ts";
import type { Runner, Runners, SessionRef } from "../runner/types.ts";

export interface Launch extends Promise<void> {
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
  config: Config;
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

export function runnerFor(ctx: MillContext, { runner }: { runner: RunnerName }): Runner {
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

export function sessionRef(job: Job, threadId: string, run: Run | undefined): SessionRef {
  return {
    threadId,
    link: job.threadLink,
    repoPath: job.repoPath,
    worktreePath: job.worktreePath,
    branchName: job.branchName,
    jobId: job.id,
    provider: run?.provider ?? job.provider,
    model: run?.model ?? job.model,
    effort: run?.effort ?? job.effort,
    agentSessionId: job.agentSessionId,
  };
}
