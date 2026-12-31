import {
  FINISHED_STATES,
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
import { liveThread, runnerFor, runnerLabel, type ThreadState } from "../runner/types.ts";
import { removalRisk, removeWorktree, withRepoLock } from "../sys/git.ts";
import type { MillDeps } from "./context.ts";

export const SESSION_OPEN_REASON =
  "someone is still using the job's session; follow-ups start when it settles";

// Databases written before the reason became runner-neutral still hold this text.
const LEGACY_SESSION_OPEN_REASON =
  "someone is still using the job's T3 Code thread; follow-ups start when it settles";

export function isSessionOpenReason(reason: string | null): boolean {
  return reason === SESSION_OPEN_REASON || reason === LEGACY_SESSION_OPEN_REASON;
}

interface Transition {
  from?: readonly JobState[];
  to: JobState;
  fields?: Partial<NewJob>;
  // Set only when a human answered or acknowledged the job's input request. Nothing else but a
  // finished job can end the wait.
  resolvesRequest?: boolean;
}

export function transition(
  ctx: MillDeps,
  key: number,
  { from, to, fields = {}, resolvesRequest = false }: Transition,
): Job | undefined {
  const job = getJob(ctx.db, key);
  const state = job?.state as JobState | undefined;

  if (!job || !state || (from && !from.includes(state)) || !canTransition(state, to)) {
    return undefined;
  }

  if (job.inputRequest && !resolvesRequest && !FINISHED_STATES.includes(to)) {
    return undefined;
  }

  updateJob(ctx.db, key, { inputRequest: null, ...fields, state: to });
  ctx.onChange();

  return job;
}

export function inSession(job: Job): boolean {
  return (
    SESSION_STATES.includes(job.state as JobState) &&
    !(job.state === "needs_input" && job.blockedReason !== null)
  );
}

export function inEditTurn(job: Job, run: Run | undefined): boolean {
  return (
    SESSION_STATES.includes(job.state as JobState) &&
    (run === undefined ? job.prUrl !== null : run.endedAt !== null)
  );
}

export function finish(ctx: MillDeps, key: number, prUrl: string): boolean {
  // The PR is worth tracking right away, but the job isn't done until someone answers the agent.
  if (getJob(ctx.db, key)?.inputRequest) {
    updateJob(ctx.db, key, { prUrl });
    ctx.onChange();

    return true;
  }

  const previous = transition(ctx, key, { to: "done", fields: { prUrl, blockedReason: null } });

  if (previous && previous.prUrl === null) {
    send(ctx, "pr_opened", key, null);
  }

  return previous !== undefined;
}

export function fail(ctx: MillDeps, key: number, run: Run | undefined, reason: string): void {
  const job = getJob(ctx.db, key);

  if (!job || job.inputRequest || !SESSION_STATES.includes(job.state as JobState)) {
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

export function threadBusy(thread: ThreadState): boolean {
  return (
    thread.status === "running" ||
    thread.activeRunId !== null ||
    thread.pendingRequestCount > 0 ||
    thread.pendingBackgroundTasks > 0
  );
}

export async function sessionBusy(ctx: MillDeps, job: Job): Promise<boolean> {
  if (!job.threadId) {
    return false;
  }

  const thread = await runnerFor(ctx.runners, job)
    .show(job.threadId)
    .then(liveThread)
    .catch(() => undefined);

  return thread !== undefined && threadBusy(thread);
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

export async function sessionRisk(ctx: MillDeps, job: Job): Promise<string | undefined> {
  if (!job.threadId) {
    return undefined;
  }

  let thread: ThreadState | undefined;

  try {
    thread = liveThread(await runnerFor(ctx.runners, job).show(job.threadId));
  } catch (error) {
    return `looking up its ${runnerLabel(ctx.runners, job)} thread failed: ${String(error)}`;
  }

  return thread && threadBusy(thread)
    ? `its ${runnerLabel(ctx.runners, job)} thread was still running a turn or background tasks`
    : undefined;
}

// Returns why the worktree and branch were kept, or undefined once they're removed.
export async function removeWorktreeIfSafe(
  ctx: MillDeps,
  job: Job,
  pushedSha?: string,
): Promise<string | undefined> {
  const busy = await sessionRisk(ctx, job);

  if (busy) {
    return busy;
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
