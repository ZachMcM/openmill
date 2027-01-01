import { existsSync } from "node:fs";
import {
  RUNNER_LABELS,
  isRunner,
  savedExecution,
  type ExecutionOverrides,
  type HandoffResult,
  type JobState,
  type RunnerName,
} from "@openmill/core";
import {
  getJob,
  latestRun,
  type Job,
  type NextRunRecord,
  type Run,
  type TakeoverRecord,
} from "@openmill/db";
import { ApiError } from "../http/validate.ts";
import { liveSession, runnerFor } from "../runner/types.ts";
import { errorDetail } from "../sys/exec.ts";
import type { MillDeps } from "./context.ts";
import { endRun, stopReason, transition } from "./lifecycle.ts";
import { releaseSessions } from "./release.ts";
import { resolveRunnerSettings } from "./runner-settings.ts";
import { busy } from "./turns.ts";

const conflict = (message: string) => new ApiError(409, message);

export function supportedRunner({ id, runner }: Job): RunnerName {
  if (!isRunner(runner)) {
    throw conflict(
      `${id} ran in ${RUNNER_LABELS[runner]}, which openmill no longer starts jobs in; add its target again with --id ${id} --force to start over`,
    );
  }

  return runner;
}

// What to queue to run a job's last run again. Null means a feature run.
export function resumedRun(run: Run | undefined): NextRunRecord | null {
  if (!run || run.kind === "feature") {
    return null;
  }

  return {
    kind: run.kind,
    trigger: run.trigger,
    gate: run.gate,
    startSha: run.startSha,
    resume: true,
    ...(run.restack ? { restack: run.restack } : {}),
  };
}

// Whether the job stopped after its last run had ended, so running that again would repeat finished
// work. The user can start a turn then, the agent can ask a question as it opens the PR, and openmill
// can run out of follow-up attempts. A run that continues such a stop counts too, since it doesn't
// say what it continues. Without a PR, an ended run is never finished work.
function stoppedAfterRun(job: Job, run: Run): boolean {
  const { endedAt, statusAt } = run;

  if (job.prUrl === null) {
    return false;
  }

  return (
    continuesTurn(run) ||
    // A run that fails ends after its last status, but a later turn leaves its end time as it was.
    (endedAt !== null && (job.state === "needs_input" || (statusAt !== null && statusAt > endedAt)))
  );
}

// Continues whatever was in progress. It settles like a turn the user started: the gate leaves the
// push to the user, and without a start commit, a branch with nothing new to push is done.
const CONTINUED_TURN: NextRunRecord = {
  kind: "followup",
  trigger: null,
  gate: "closed",
  startSha: null,
  resume: true,
};

// Every other follow-up has a trigger.
export function continuesTurn({ kind, trigger }: Run): boolean {
  return kind === "followup" && trigger === null;
}

// Runs a failed or needs_input job's last run again with other settings. The same agent resumes its
// conversation in a new tab, since a running agent keeps the settings it started with. Another agent
// can't resume it, so that one starts its own session in the same worktree.
// Without overrides, it starts a takeover again whose agent never read its prompt.
export async function rerunWith(
  ctx: MillDeps,
  job: Job,
  overrides: ExecutionOverrides,
): Promise<HandoffResult> {
  const runner = supportedRunner(job);
  const run = latestRun(ctx.db, job.key);
  const session = job.sessionLabel ?? `openmill show ${job.id}`;

  if (!run) {
    throw conflict(`${job.id} has no run to hand off; reply in its session (${session})`);
  }

  const saved = savedExecution(job) ?? { runner, agent: null, model: null, effort: null };
  const settings = resolveRunnerSettings(ctx.runners, saved, [overrides]);

  if (!settings.ok) {
    throw new ApiError(400, settings.error);
  }

  const { agent, model, effort } = settings.value;
  // Closing the old session first would strand the job if the new agent can't start.
  const readiness = await runnerFor(ctx.runners, job).ready(agent);

  if (!readiness.ok) {
    throw conflict(`${agent} can't continue ${job.id}: ${readiness.reason}`);
  }

  const switched = agent !== job.agent;
  const afterRun = stoppedAfterRun(job, run);
  const takeover = switched || afterRun ? await takeoverFrom(ctx, job, run) : null;

  // Only the conversation says what was in progress.
  if (afterRun && !takeover?.transcript) {
    throw conflict(
      `the transcript of ${job.id} can't be found, and only it says what was in progress; reply in its session (${session})`,
    );
  }

  const isUnchanged = () => {
    const current = getJob(ctx.db, job.key);

    return (
      current?.state === job.state &&
      current.agent === job.agent &&
      current.threadId === job.threadId &&
      latestRun(ctx.db, job.key)?.id === run.id
    );
  };

  if (!isUnchanged()) {
    throw conflict(`${job.id} changed while it was being handed off; try again`);
  }

  if (job.threadId !== null) {
    const lookup = await ctx.runners[job.runner]?.show(job.threadId).catch(() => undefined);
    const live = liveSession(lookup);

    if (live && busy(live)) {
      throw conflict(`${job.id} is running again; wait for it to stop before handing it off`);
    }

    if (!isUnchanged()) {
      throw conflict(`${job.id} changed while it was being handed off; try again`);
    }
  }

  await releaseSessions(ctx, [{ job, runner, conflict }]);

  if (!isUnchanged()) {
    throw conflict(`${job.id} changed while it was being handed off; try again`);
  }

  transition(ctx, job.key, {
    from: [job.state as JobState],
    to: "queued",
    fields: {
      agent,
      model,
      effort,
      blockedReason: null,
      pendingInputReason: null,
      nextRun: afterRun ? CONTINUED_TURN : resumedRun(run),
      ...(switched ? { threadId: null, sessionLabel: null, agentSessionId: null, takeover } : {}),
    },
  });

  if (run.endedAt === null) {
    endRun(ctx, run, {
      status: "cancelled",
      reason: switched ? `${agent} took over` : "requeued",
    });
  }

  ctx.onSchedule();

  return {
    state: "queued",
    transcriptMissing: takeover?.transcript === null,
  };
}

async function takeoverFrom(ctx: MillDeps, job: Job, run: Run): Promise<TakeoverRecord | null> {
  // The job's agent never started on its own takeover, so the work is still the earlier agent's.
  if (job.takeover) {
    return job.takeover;
  }

  // A job that failed before its first session has no work to take over.
  if (job.threadId === null && !existsSync(job.worktreePath)) {
    return null;
  }

  const reason = stopReason(job, run);

  try {
    const { agentSessionId, worktreePath } = job;
    const transcript = await runnerFor(ctx.runners, job).findTranscript?.({
      agent: run.agent ?? job.agent,
      agentSessionId,
      worktreePath,
    });

    return { transcript: transcript ?? null, reason };
  } catch (error) {
    ctx.log(`finding the transcript of ${job.id} failed: ${errorDetail(error)}`);

    return { transcript: null, reason };
  }
}
