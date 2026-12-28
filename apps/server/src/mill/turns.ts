import { updateRun, type Db, type NewRun, type Run } from "@openmill/db";
import { idleSettlesAt, justWentIdle, type ThreadState } from "../runner/types.ts";

const SETTLE_GRACE_MS = 15_000;
const REGISTERED_GRACE_MS = 3_000;
const START_TIMEOUT_MS = 2 * 60_000;

export function busy(thread: ThreadState): boolean {
  return thread.status === "running" || thread.activeRunId !== null;
}

export type TurnStatus = "waiting" | "never_started" | "blocked" | "settled";

// Reads the turn openmill is waiting on for a running job.
export function turnStatus(
  run: Run | undefined,
  thread: ThreadState,
  now = Date.now(),
): TurnStatus {
  if (thread.statusUpdatedAt !== undefined) {
    return timedTurnStatus(run, thread, now);
  }

  if (thread.pendingRequestCount > 0) {
    return "blocked";
  }

  return settled(run, thread, now) ? "settled" : "waiting";
}

function turnStartedAt(run: Run): Date {
  return run.deliveredAt ?? run.statusAt ?? run.startedAt;
}

function timedTurnStatus(run: Run | undefined, thread: ThreadState, now: number): TurnStatus {
  const updatedAt = thread.statusUpdatedAt;
  const startedAt = run && turnStartedAt(run);
  const blocked = thread.pendingRequestCount > 0;

  if (!updatedAt || (startedAt && updatedAt < startedAt)) {
    const overdue = startedAt && now - startedAt.getTime() >= START_TIMEOUT_MS;

    return overdue && (blocked || !busy(thread)) ? "never_started" : "waiting";
  }

  if (blocked) {
    return "blocked";
  }

  return busy(thread) || thread.pendingBackgroundTasks > 0 || justWentIdle(thread, now)
    ? "waiting"
    : "settled";
}

// The next time the turn can read differently even if the runner reports nothing new.
export function recheckAt(
  run: Run | undefined,
  thread: ThreadState,
  now: number,
): number | undefined {
  const times = [
    idleSettlesAt(thread),
    run && turnStartedAt(run).getTime() + START_TIMEOUT_MS,
  ].filter((time) => time !== undefined && time > now) as number[];

  return times.length > 0 ? Math.min(...times) : undefined;
}

// T3 Code can report a thread idle for a moment after start or send, before the new run registers.
function settled(run: Run | undefined, thread: ThreadState, now: number): boolean {
  if (busy(thread) || thread.pendingBackgroundTasks > 0) {
    return false;
  }

  if (!run) {
    return true;
  }

  const registered = run.runnerRunId !== null && thread.latestRunId === run.runnerRunId;

  return now - run.startedAt.getTime() >= (registered ? REGISTERED_GRACE_MS : SETTLE_GRACE_MS);
}

export function hasNewerTurn(run: Run, thread: ThreadState, now = Date.now()): boolean {
  if (thread.statusUpdatedAt !== undefined) {
    const actedAt = run.statusAt ?? run.deliveredAt ?? run.startedAt;

    return (
      thread.statusUpdatedAt !== null &&
      thread.statusUpdatedAt > actedAt &&
      !justWentIdle(thread, now)
    );
  }

  return (
    run.runnerRunId !== null &&
    thread.latestRunId !== null &&
    thread.latestRunId !== run.runnerRunId
  );
}

// Whether a needs_input job's turn has ended. T3 Code keeps the same run ID after a question is
// answered, so a turn that ends before it's seen working again never looks newer.
export function answeredTurnEnded(run: Run, thread: ThreadState): boolean {
  return (
    hasNewerTurn(run, thread) ||
    (thread.statusUpdatedAt === undefined && run.result?.midTurn === true)
  );
}

// The status time to store on a run when openmill acts on what the thread reports.
export function statusFields(thread: ThreadState): Pick<NewRun, "statusAt"> {
  return thread.statusUpdatedAt ? { statusAt: thread.statusUpdatedAt } : {};
}

export function syncRun(db: Db, run: Run, thread: ThreadState): Run {
  const runnerRunId = thread.activeRunId ?? thread.latestRunId;
  const fields = {
    ...statusFields(thread),
    ...(runnerRunId === null ? {} : { runnerRunId }),
  };

  updateRun(db, run.id, fields);

  return { ...run, ...fields };
}
