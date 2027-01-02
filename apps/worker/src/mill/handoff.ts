import { existsSync } from "node:fs";
import {
  RUNNER_LABELS,
  isRunner,
  savedExecution,
  type Config,
  resolveRepoConfig,
  type ExecutionOverrides,
  type HandoffResult,
  type RunnerName,
  type StateJob,
  type StateNextRun,
  type StateRun,
  type StateTakeover,
} from "@openmill/core";
import { ApiError } from "../http/errors.ts";
import { liveSession, runnerFor, unavailableRunnerReason } from "../runner/types.ts";
import { errorDetail } from "../sys/exec.ts";
import type { MillDeps } from "./context.ts";
import { endRun, stopReason, transition } from "./lifecycle.ts";
import { releaseSessions } from "./release.ts";
import { resolveRunnerSettings } from "./runner-settings.ts";
import { busy } from "./turns.ts";

const conflict = (message: string) => new ApiError(409, message);

export function supportedRunner({ id, runner }: Pick<StateJob, "id" | "runner">): RunnerName {
  if (!isRunner(runner)) {
    throw conflict(
      `${id} ran in ${RUNNER_LABELS[runner]}, which openmill no longer starts jobs in; add its target again with --id ${id} --force to start over`,
    );
  }

  return runner;
}

// What to queue to run a job's last run again. Null means a feature run.
export function resumedRun(run: StateRun | undefined): StateNextRun | null {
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
function stoppedAfterRun(job: StateJob, run: StateRun): boolean {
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
const CONTINUED_TURN: StateNextRun = {
  kind: "followup",
  trigger: null,
  gate: "closed",
  startSha: null,
  resume: true,
};

// Every other follow-up has a trigger.
export function continuesTurn({ kind, trigger }: Pick<StateRun, "kind" | "trigger">): boolean {
  return kind === "followup" && trigger === null;
}

// The same runner and agent resume their conversation with the new settings.
// A different runner or agent starts its own session in the same worktree.
// Without overrides, it starts a takeover again whose agent never read its prompt.
export async function rerunWith(
  ctx: MillDeps,
  job: StateJob,
  overrides: ExecutionOverrides,
  config: Config,
): Promise<HandoffResult> {
  const runner = overrides.runner ?? supportedRunner(job);

  if (!ctx.runners[job.runner]) {
    throw conflict(unavailableRunnerReason(job.runner));
  }

  const run = ctx.state.latestRun(job.key);
  const session = job.sessionLabel ?? `openmill show ${job.id}`;

  if (!run) {
    throw conflict(`${job.id} has no run to hand off; reply in its session (${session})`);
  }

  const base =
    runner !== job.runner
      ? resolveRepoConfig(config, job.repoPath)
      : (savedExecution(job) ?? { runner, agent: null, model: null, effort: null });
  const settings = resolveRunnerSettings(ctx.runners, base, [overrides]);

  if (!settings.ok) {
    throw new ApiError(400, settings.error);
  }

  const { runner: targetRunner, agent, model, effort } = settings.value;
  const target = agent ?? RUNNER_LABELS[targetRunner];
  // Closing the old session first would strand the job if the new agent can't start.
  const readiness = await runnerFor(ctx.runners, settings.value).ready(agent);

  if (!readiness.ok) {
    throw conflict(`${target} can't continue ${job.id}: ${readiness.reason}`);
  }

  const switched = targetRunner !== job.runner || agent !== job.agent;
  const afterRun = stoppedAfterRun(job, run);
  const takeover = switched || afterRun ? await takeoverFrom(ctx, job, run) : null;

  // Only the conversation says what was in progress.
  if (afterRun && !takeover?.transcript) {
    throw conflict(
      `the transcript of ${job.id} can't be found, and only it says what was in progress; reply in its session (${session})`,
    );
  }

  const isUnchanged = async () => {
    await ctx.state.refresh();
    const current = ctx.state.getJob(job.key);

    return (
      current?.state === job.state &&
      current.runner === job.runner &&
      current.agent === job.agent &&
      current.threadId === job.threadId &&
      ctx.state.latestRun(job.key)?.id === run.id
    );
  };

  if (!(await isUnchanged())) {
    throw conflict(`${job.id} changed while it was being handed off; try again`);
  }

  if (job.threadId !== null) {
    const lookup = await ctx.runners[job.runner]?.show(job.threadId).catch(() => undefined);
    const live = liveSession(lookup);

    if (live && busy(live)) {
      throw conflict(`${job.id} is running again; wait for it to stop before handing it off`);
    }

    if (!(await isUnchanged())) {
      throw conflict(`${job.id} changed while it was being handed off; try again`);
    }
  }

  // Release the old session but keep its checkout, including unfinished work.
  await releaseSessions(ctx, [{ job, runner: job.runner, conflict }]);

  if (!(await isUnchanged())) {
    throw conflict(`${job.id} changed while it was being handed off; try again`);
  }

  const moved = await transition(ctx, job.key, {
    from: [job.state],
    to: "queued",
    fields: {
      runner: targetRunner,
      agent,
      model,
      effort,
      blockedReason: null,
      pendingInputReason: null,
      nextRun: afterRun ? CONTINUED_TURN : resumedRun(run),
      ...(switched
        ? { threadId: null, threadLink: null, sessionLabel: null, agentSessionId: null, takeover }
        : {}),
    },
  });

  if (!moved) {
    throw conflict(`${job.id} changed while it was being handed off; try again`);
  }

  if (run.endedAt === null) {
    await endRun(ctx, run, {
      status: "cancelled",
      reason: switched ? `${target} took over` : "requeued",
    });
  }

  ctx.onSchedule();

  return {
    state: "queued",
    transcriptMissing: takeover?.transcript === null,
  };
}

async function takeoverFrom(
  ctx: MillDeps,
  job: StateJob,
  run: StateRun,
): Promise<StateTakeover | null> {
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
