import { prLabel, type Paths, type StateJob, type StateRun } from "@openmill/core";
import type { GitHub } from "../github/client.ts";
import type { Notify } from "../notifier/index.ts";
import type { Runners, SessionRef } from "../runner/types.ts";
import type { WorkerStateSync } from "../worker/state-sync.ts";
import type { LaunchTracker } from "./launches.ts";

export interface MillDeps {
  readonly state: WorkerStateSync;
  readonly shutdown?: AbortSignal;
  readonly paths: Paths;
  readonly workerId: string;
  readonly runners: Runners;
  readonly github: GitHub;
  readonly notifier: Notify;
  readonly launches: LaunchTracker;
  readonly log: (message: string) => void;
  readonly onSchedule: () => void;
}

export function sessionRef(job: StateJob, threadId: string, run: StateRun | undefined): SessionRef {
  return {
    threadId,
    repoPath: job.repoPath,
    worktreePath: job.worktreePath,
    branchName: job.branchName,
    owner: job,
    jobId: job.id,
    prLabel: prLabel(job),
    agent: run?.agent ?? job.agent,
    model: run?.model ?? job.model,
    effort: run?.effort ?? job.effort,
    agentSessionId: job.agentSessionId,
    callerSessionId: job.rexSessionId,
  };
}
