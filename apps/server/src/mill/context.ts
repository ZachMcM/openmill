import { prLabel, type Paths } from "@openmill/core";
import type { Db, Job, Run } from "@openmill/db";
import type { GitHub } from "../github/client.ts";
import type { Notify } from "../notifier/index.ts";
import type { Runners, SessionRef } from "../runner/types.ts";
import type { LaunchTracker } from "./launches.ts";

export interface MillDeps {
  readonly db: Db;
  readonly paths: Paths;
  readonly runners: Runners;
  readonly github: GitHub;
  readonly notifier: Notify;
  readonly launches: LaunchTracker;
  readonly log: (message: string) => void;
  readonly debug: (message: string) => void;
  readonly onChange: () => void;
  readonly onSchedule: () => void;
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
