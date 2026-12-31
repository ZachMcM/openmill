import { existsSync } from "node:fs";
import {
  RUNNER_LABELS,
  isRunner,
  savedExecution,
  type JobState,
  type RequeueRequest,
  type RunnerName,
} from "@openmill/core";
import { getJob, latestRun, type Job, type NextRunRecord, type Run } from "@openmill/db";
import { ApiError } from "../http/validate.ts";
import { runnerFor } from "../runner/types.ts";
import type { MillDeps } from "./context.ts";
import { endRun, transition } from "./lifecycle.ts";
import { releaseSessions } from "./release.ts";
import { resolveRunnerSettings } from "./runner-settings.ts";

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

// Runs a failed or needs_input job's unfinished run again with other settings. The same agent
// resumes its conversation in a new tab, since a running agent keeps the settings it started with.
// Another agent can't resume it, so that one starts its own session in the same worktree.
// Without overrides, it starts a takeover again whose agent never read its prompt.
export async function requeueWithSettings(
  ctx: MillDeps,
  job: Job,
  overrides: RequeueRequest,
): Promise<void> {
  const runner = supportedRunner(job);
  const run = latestRun(ctx.db, job.key);

  // A turn the user started has no run, and only its own session knows what they asked for.
  if (!run || (job.state === "needs_input" && run.endedAt !== null)) {
    throw conflict(
      `${job.id} has no unfinished run to continue with other settings; reply in its session (${job.sessionLabel ?? `openmill show ${job.id}`})`,
    );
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
    throw conflict(`${job.id} can't switch to ${agent}: ${readiness.reason}`);
  }

  await releaseSessions(ctx, [{ job, runner, conflict }]);

  const current = getJob(ctx.db, job.key);

  if (
    current?.state !== job.state ||
    current.threadId !== job.threadId ||
    latestRun(ctx.db, job.key)?.id !== run.id
  ) {
    throw conflict(`${job.id} changed while it was being requeued; try again`);
  }

  const switched = agent !== current.agent;
  // A job that failed before its first session has no work to take over.
  const hasWork = current.threadId !== null || existsSync(current.worktreePath);

  transition(ctx, job.key, {
    from: [job.state as JobState],
    to: "queued",
    fields: {
      agent,
      model,
      effort,
      blockedReason: null,
      pendingInputReason: null,
      nextRun: resumedRun(run),
      ...(switched
        ? {
            threadId: null,
            sessionLabel: null,
            agentSessionId: null,
            takeover: current.takeover || hasWork,
          }
        : {}),
    },
  });

  if (run.endedAt === null) {
    endRun(ctx, run, {
      status: "cancelled",
      reason: switched ? `${agent} took over` : "requeued",
    });
  }

  ctx.onSchedule();
}
