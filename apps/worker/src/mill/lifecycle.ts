import {
  FINISHED_STATES,
  RUNNER_LABELS,
  SESSION_STATES,
  canTransition,
  notificationFor,
  type JobState,
  type NotificationEvent,
  type StateJob,
  type StatePatchJobRequest,
  type StateRun,
  type StateRunResult,
} from "@openmill/core";
import { ApiClientError } from "@openmill/server/client";
import type { DiscoveredPr } from "../github/discover.ts";
import { notificationPayload } from "../notifier/index.ts";
import { liveSession, runnerFor, type SessionState } from "../runner/types.ts";
import { ownsWorktree, removalRisk, removeWorktree, withRepoLock } from "../sys/git.ts";
import type { MillDeps } from "./context.ts";
import { busy } from "./turns.ts";

export const SESSION_OPEN_REASON =
  "someone is still using the job's session; follow-ups start when it settles";

type JobPatchFields = Omit<StatePatchJobRequest, "workerId" | "state">;

interface Transition {
  from?: readonly JobState[];
  to: JobState;
  fields?: JobPatchFields;
}

export async function transition(
  ctx: MillDeps,
  key: number,
  { from, to, fields = {} }: Transition,
): Promise<StateJob | undefined> {
  const job = ctx.state.getJob(key);

  if (!job || (from && !from.includes(job.state)) || !canTransition(job.state, to)) {
    return undefined;
  }

  // A question never carries over to a new run, or past the end of its own.
  const dropsQuestion = job.state === "queued" || to === "failed" || FINISHED_STATES.includes(to);

  try {
    await ctx.state.patchJob(key, {
      ...(dropsQuestion ? { pendingInputReason: null } : {}),
      waitReason: null,
      ...fields,
      state: to,
    });
  } catch (error) {
    if (error instanceof ApiClientError && (error.status === 404 || error.status === 409)) {
      return undefined;
    }

    throw error;
  }

  return job;
}

export function inSession(job: StateJob): boolean {
  return (
    SESSION_STATES.includes(job.state) &&
    !(job.state === "needs_input" && job.blockedReason !== null && job.pendingInputReason === null)
  );
}

// Whether the user has been asked the agent's question. A question asked since then clears
// blockedReason, so it isn't mistaken for the one being answered.
export function awaitsAnswer(job: StateJob): boolean {
  return (
    job.state === "needs_input" && job.pendingInputReason !== null && job.blockedReason !== null
  );
}

// Whether openmill stopped because the session was open. An agent's question can read the same.
export function awaitsOpenSession(job: StateJob): boolean {
  return job.blockedReason === SESSION_OPEN_REASON && job.pendingInputReason === null;
}

// The fields to set when a needs_input job moves on.
export function answeredFields(job: StateJob): JobPatchFields {
  return { blockedReason: null, ...(awaitsAnswer(job) ? { pendingInputReason: null } : {}) };
}

// Whether openmill can start its own work on the job.
export function canStartWork(job: StateJob | undefined): boolean {
  return job?.state === "done" && job.pendingInputReason === null;
}

export function inEditTurn(job: StateJob, run: StateRun | undefined): boolean {
  return (
    SESSION_STATES.includes(job.state) &&
    (run === undefined ? job.prUrl !== null : run.endedAt !== null)
  );
}

export async function finish(ctx: MillDeps, key: number, prUrl: string): Promise<boolean> {
  const previous = await transition(ctx, key, {
    to: "done",
    fields: { prUrl, blockedReason: null },
  });

  if (previous && previous.prUrl === null) {
    send(ctx, "pr_opened", key, null);
  }

  return previous !== undefined;
}

export async function fail(
  ctx: MillDeps,
  key: number,
  run: StateRun | undefined,
  reason: string,
): Promise<void> {
  const job = ctx.state.getJob(key);

  if (!job || !SESSION_STATES.includes(job.state)) {
    return;
  }

  if (run) {
    await endRun(ctx, run, { status: "failed", reason });
  }

  const previous = await transition(ctx, key, {
    from: SESSION_STATES,
    to: "failed",
    fields: { blockedReason: null },
  });

  if (previous) {
    notify(ctx, key, previous.state, "failed", reason);
  }
}

export async function needsInput(
  ctx: MillDeps,
  key: number,
  reason: string,
  exhausted = false,
): Promise<void> {
  if (
    canStartWork(ctx.state.getJob(key)) &&
    (await transition(ctx, key, {
      from: ["done"],
      to: "needs_input",
      fields: { blockedReason: reason },
    }))
  ) {
    notify(ctx, key, "done", "needs_input", reason, exhausted);
  }
}

export async function awaitPush(ctx: MillDeps, key: number): Promise<void> {
  if (await transition(ctx, key, { from: ["running"], to: "awaiting_push" })) {
    notify(ctx, key, "running", "awaiting_push", null);
  }
}

// Why a job is waiting or failed, if openmill knows.
export function stopReason(job: StateJob, run: StateRun | undefined): string | null {
  const runReason =
    job.state === "needs_input" || job.state === "failed" ? (run?.result?.reason ?? null) : null;

  return job.blockedReason ?? job.waitReason ?? runReason;
}

export async function endRun(
  ctx: MillDeps,
  run: StateRun,
  result: StateRunResult,
): Promise<StateRun> {
  return ctx.state.patchRun(run.id, { endedAt: run.endedAt ?? Date.now(), result });
}

export async function findPr(ctx: MillDeps, job: StateJob): Promise<DiscoveredPr | undefined> {
  return ctx.github
    .findPr(job.repoPath, job.branchName, new Date(job.createdAt))
    .catch((error: unknown) => {
      ctx.log(`gh pr list for ${job.id} failed: ${String(error)}`);

      return undefined;
    });
}

export function notify(
  ctx: MillDeps,
  key: number,
  from: JobState,
  to: JobState,
  reason: string | null,
  exhausted = false,
): void {
  const event = notificationFor(from, to, exhausted);

  if (event) {
    send(ctx, event, key, reason);
  }
}

export function send(
  ctx: MillDeps,
  event: NotificationEvent,
  key: number,
  reason: string | null,
): void {
  const job = ctx.state.getJob(key);

  if (!job) {
    return;
  }

  try {
    ctx.notifier(notificationPayload(event, job, reason));
  } catch (error) {
    ctx.log(`notification for ${job.id} failed: ${String(error)}`);
  }
}

export function hasOpenWork(session: SessionState): boolean {
  return busy(session) || session.pendingRequestCount > 0 || session.pendingBackgroundTasks > 0;
}

export async function sessionBusy(ctx: MillDeps, job: StateJob): Promise<boolean> {
  if (!job.threadId) {
    return false;
  }

  const session = await runnerFor(ctx.runners, job)
    .show(job.threadId)
    .then(liveSession)
    .catch(() => undefined);

  return session !== undefined && hasOpenWork(session);
}

export async function sessionGone(ctx: MillDeps, job: StateJob): Promise<boolean> {
  return (
    job.threadId !== null &&
    (await ctx.runners[job.runner]?.show(job.threadId).catch(() => undefined)) === "gone"
  );
}

export async function closeSession(ctx: MillDeps, job: StateJob): Promise<void> {
  if (job.threadId) {
    await ctx.runners[job.runner]?.close?.({ ...job, threadId: job.threadId });
  }
}

// A turn can outlive the tab the user closed. Once the job has settled, the session may be one that
// the user opened themselves.
export async function stopLeftoverTurn(
  ctx: MillDeps,
  key: number,
  threadId: string,
): Promise<void> {
  const job = ctx.state.getJob(key);

  if (
    job?.threadId !== threadId ||
    (job.state !== "running" && job.state !== "needs_input") ||
    ctx.launches.isLaunching(key)
  ) {
    return;
  }

  try {
    await ctx.runners[job.runner]?.stopTurn?.({ ...job, threadId });
  } catch (error) {
    ctx.log(`stopping the turn ${job.id} left behind failed: ${String(error)}`);
  }
}

async function sessionRisk(ctx: MillDeps, job: StateJob): Promise<string | undefined> {
  if (!job.threadId) {
    return undefined;
  }

  let session: SessionState | undefined;

  try {
    session = liveSession(await runnerFor(ctx.runners, job).show(job.threadId));
  } catch (error) {
    return `looking up its ${RUNNER_LABELS[job.runner]} thread failed: ${String(error)}`;
  }

  return session && hasOpenWork(session)
    ? `its ${RUNNER_LABELS[job.runner]} thread was still running a turn or background tasks`
    : undefined;
}

// Returns why the worktree and branch were kept, or undefined once the job has none left. Another
// job's worktree isn't a reason, because this job never had it.
export async function removeWorktreeIfSafe(
  ctx: MillDeps,
  job: StateJob,
  pushedSha?: string,
): Promise<string | undefined> {
  const inUse = await sessionRisk(ctx, job);

  if (inUse) {
    return inUse;
  }

  return withRepoLock(job.repoPath, async () => {
    if (!(await ownsWorktree(job.worktreePath, job))) {
      await closeSession(ctx, job);

      return undefined;
    }

    const risk = await removalRisk(job.repoPath, job.worktreePath, job.branchName, pushedSha);

    if (!risk) {
      await closeSession(ctx, job);
      await removeWorktree(job.repoPath, job.worktreePath, job.branchName);
    }

    return risk;
  });
}
