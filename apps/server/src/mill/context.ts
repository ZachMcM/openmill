import type { Config, Paths, PrObservation, RunnerName } from "@openmill/core";
import type { Db, Job } from "@openmill/db";
import type { GitHub } from "../github/client.ts";
import type { Notify } from "../notifier/index.ts";
import type { Runner, Runners } from "../runner/types.ts";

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
  launches: Set<Promise<void>>;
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
