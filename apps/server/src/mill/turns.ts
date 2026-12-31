import { updateRun, type Db, type NewRun, type Run } from "@openmill/db";
import { idleSettlesAt, justWentIdle, type SessionState } from "../runner/types.ts";

const START_TIMEOUT_MS = 2 * 60_000;

export function busy(session: SessionState): boolean {
  return session.status === "running";
}

export type TurnStatus = "waiting" | "never_started" | "blocked" | "settled";

function turnStartedAt(run: Run): Date {
  return run.deliveredAt ?? run.statusAt ?? run.startedAt;
}

// Reads the turn openmill is waiting on for a running job.
export function turnStatus(
  run: Run | undefined,
  session: SessionState,
  now = Date.now(),
): TurnStatus {
  const updatedAt = session.statusUpdatedAt;
  const startedAt = run && turnStartedAt(run);
  const blocked = session.pendingRequestCount > 0;

  if (!updatedAt || (startedAt && updatedAt < startedAt)) {
    const overdue = startedAt && now - startedAt.getTime() >= START_TIMEOUT_MS;

    return overdue && (blocked || !busy(session)) ? "never_started" : "waiting";
  }

  if (blocked) {
    return "blocked";
  }

  return busy(session) || session.pendingBackgroundTasks > 0 || justWentIdle(session, now)
    ? "waiting"
    : "settled";
}

// The next time the turn can read differently even if the runner reports nothing new.
export function recheckAt(
  run: Run | undefined,
  session: SessionState,
  now: number,
): number | undefined {
  const times = [
    idleSettlesAt(session),
    run && turnStartedAt(run).getTime() + START_TIMEOUT_MS,
  ].filter((time) => time !== undefined && time > now) as number[];

  return times.length > 0 ? Math.min(...times) : undefined;
}

export function hasNewerTurn(run: Run, session: SessionState, now = Date.now()): boolean {
  const actedAt = run.statusAt ?? run.deliveredAt ?? run.startedAt;

  return (
    session.statusUpdatedAt !== null &&
    session.statusUpdatedAt > actedAt &&
    !justWentIdle(session, now)
  );
}

// The status time to store on a run when openmill acts on what the session reports.
export function statusFields({ statusUpdatedAt }: SessionState): Pick<NewRun, "statusAt"> {
  return statusUpdatedAt ? { statusAt: statusUpdatedAt } : {};
}

export function syncRun(db: Db, run: Run, session: SessionState): Run {
  const fields = statusFields(session);

  updateRun(db, run.id, fields);

  return { ...run, ...fields };
}
