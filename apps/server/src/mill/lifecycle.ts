import {
  FINISHED_STATES,
  RUNNER_LABELS,
  SESSION_STATES,
  canTransition,
  notificationFor,
  type JobState,
  type NotificationEvent,
} from "@openmill/core";
import {
  getJob,
  updateJob,
  updateRun,
  type Job,
  type NewJob,
  type Run,
  type RunResultRecord,
} from "@openmill/db";
import type { DiscoveredPr } from "../github/discover.ts";
import { notificationPayload } from "../notifier/index.ts";
import { liveSession, runnerFor, type SessionState } from "../runner/types.ts";
import { removalRisk, removeWorktree, withRepoLock } from "../sys/git.ts";
import type { MillDeps } from "./context.ts";
import { busy } from "./turns.ts";

export const SESSION_OPEN_REASON =
  "someone is still using the job's session; follow-ups start when it settles";

interface Transition {
  from?: readonly JobState[];
  to: JobState;
  fields?: Partial<NewJob>;
}

export function transition(
  ctx: MillDeps,
  key: number,
  { from, to, fields = {} }: Transition,
): Job | undefined {
  const job = getJob(ctx.db, key);
  const state = job?.state as JobState | undefined;

  if (!job || !state || (from && !from.includes(state)) || !canTransition(state, to)) {
    return undefined;
  }

  // A question never carries over to a new run, or past the end of its own.
  const dropsQuestion = state === "queued" || to === "failed" || FINISHED_STATES.includes(to);

  updateJob(ctx.db, key, {
    ...(dropsQuestion ? { pendingInputReason: null } : {}),
    waitReason: null,
    ...fields,
    state: to,
  });
  ctx.onChange();

  return job;
}

export function inSession(job: Job): boolean {
  return (
    SESSION_STATES.includes(job.state as JobState) &&
    !(job.state === "needs_input" && job.blockedReason !== null && job.pendingInputReason === null)
  );
}

// Whether the user has been asked the agent's question. A question asked since then clears
// blockedReason, so it isn't mistaken for the one being answered.
export function awaitsAnswer(job: Job): boolean {
  return (
    job.state === "needs_input" && job.pendingInputReason !== null && job.blockedReason !== null
  );
}

// Whether openmill stopped because the session was open. An agent's question can read the same.
export function awaitsOpenSession(job: Job): boolean {
  return job.blockedReason === SESSION_OPEN_REASON && job.pendingInputReason === null;
}

// The fields to set when a needs_input job moves on.
export function answeredFields(job: Job): Partial<NewJob> {
  return { blockedReason: null, ...(awaitsAnswer(job) ? { pendingInputReason: null } : {}) };
}

// Whether openmill can start its own work on the job.
export function canStartWork(job: Job | undefined): boolean {
  return job?.state === "done" && job.pendingInputReason === null;
}

export function inEditTurn(job: Job, run: Run | undefined): boolean {
  return (
    SESSION_STATES.includes(job.state as JobState) &&
    (run === undefined ? job.prUrl !== null : run.endedAt !== null)
  );
}

export function finish(ctx: MillDeps, key: number, prUrl: string): boolean {
  const previous = transition(ctx, key, { to: "done", fields: { prUrl, blockedReason: null } });

  if (previous && previous.prUrl === null) {
    send(ctx, "pr_opened", key, null);
  }

  return previous !== undefined;
}

export function fail(ctx: MillDeps, key: number, run: Run | undefined, reason: string): void {
  const job = getJob(ctx.db, key);

  if (!job || !SESSION_STATES.includes(job.state as JobState)) {
    return;
  }

  if (run) {
    endRun(ctx, run, { status: "failed", reason });
  }

  const previous = transition(ctx, key, {
    from: SESSION_STATES,
    to: "failed",
    fields: { blockedReason: null },
  });

  if (previous) {
    notify(ctx, key, previous.state as JobState, "failed", reason);
  }
}

export function needsInput(ctx: MillDeps, key: number, reason: string, exhausted = false): void {
  if (
    canStartWork(getJob(ctx.db, key)) &&
    transition(ctx, key, { from: ["done"], to: "needs_input", fields: { blockedReason: reason } })
  ) {
    notify(ctx, key, "done", "needs_input", reason, exhausted);
  }
}

export function awaitPush(ctx: MillDeps, key: number): void {
  if (transition(ctx, key, { from: ["running"], to: "awaiting_push" })) {
    notify(ctx, key, "running", "awaiting_push", null);
  }
}

// Why a job is waiting or failed, if openmill knows.
export function stopReason(job: Job, run: Run | undefined): string | null {
  const runReason =
    job.state === "needs_input" || job.state === "failed" ? (run?.result?.reason ?? null) : null;

  return job.blockedReason ?? job.waitReason ?? runReason;
}

export function endRun(ctx: MillDeps, run: Run, result: RunResultRecord): void {
  updateRun(ctx.db, run.id, { endedAt: run.endedAt ?? new Date(), result });
}

export async function findPr(ctx: MillDeps, job: Job): Promise<DiscoveredPr | undefined> {
  return ctx.github.findPr(job.repoPath, job.branchName, job.createdAt).catch((error: unknown) => {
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
  const job = getJob(ctx.db, key);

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

export async function sessionBusy(ctx: MillDeps, job: Job): Promise<boolean> {
  if (!job.threadId) {
    return false;
  }

  const session = await runnerFor(ctx.runners, job)
    .show(job.threadId)
    .then(liveSession)
    .catch(() => undefined);

  return session !== undefined && hasOpenWork(session);
}

export async function sessionGone(ctx: MillDeps, job: Job): Promise<boolean> {
  return (
    job.threadId !== null &&
    (await ctx.runners[job.runner]?.show(job.threadId).catch(() => undefined)) === "gone"
  );
}

export async function closeSession(ctx: MillDeps, job: Job): Promise<void> {
  if (job.threadId) {
    await ctx.runners[job.runner]?.close?.(job.threadId);
  }
}

async function sessionRisk(ctx: MillDeps, job: Job): Promise<string | undefined> {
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

// Returns why the worktree and branch were kept, or undefined once they're removed.
export async function removeWorktreeIfSafe(
  ctx: MillDeps,
  job: Job,
  pushedSha?: string,
): Promise<string | undefined> {
  const inUse = await sessionRisk(ctx, job);

  if (inUse) {
    return inUse;
  }

  return withRepoLock(job.repoPath, async () => {
    const risk = await removalRisk(job.repoPath, job.worktreePath, job.branchName, pushedSha);

    if (!risk) {
      await closeSession(ctx, job);
      await removeWorktree(job.repoPath, job.worktreePath, job.branchName);
    }

    return risk;
  });
}
