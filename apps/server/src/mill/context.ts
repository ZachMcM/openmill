import { prLabel, type Paths, type PrObservation } from "@openmill/core";
import type { Db, Job, Run } from "@openmill/db";
import type { GitHub } from "../github/client.ts";
import type { Notify } from "../notifier/index.ts";
import type { Runners, SessionRef } from "../runner/types.ts";
import type { LaunchTracker } from "./launches.ts";

export interface MillContext {
  db: Db;
  paths: Paths;
  runners: Runners;
  github: GitHub;
  log: (message: string) => void;
  debug: (message: string) => void;
  notifier: Notify;
  readonly launches: LaunchTracker;
  schedule: () => void;
  emitChange: () => void;
  refresh: (job: Job) => Promise<PrObservation | undefined>;
  wakeThreads: () => void;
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
