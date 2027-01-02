import type { StatePatchRunRequest, StateRun } from "@openmill/core";
import { idleSettlesAt, justWentIdle, type SessionState } from "../runner/types.ts";
import type { WorkerStateSync } from "../worker/state-sync.ts";

const START_TIMEOUT_MS = 2 * 60_000;

export function busy(session: SessionState): boolean {
  return session.status === "running";
}

export type TurnStatus = "waiting" | "never_started" | "blocked" | "settled";

function turnStartedAt(run: StateRun): number {
  return run.deliveredAt ?? run.statusAt ?? run.startedAt;
}

// Reads the turn openmill is waiting on for a running job.
export function turnStatus(
  run: StateRun | undefined,
  session: SessionState,
  now = Date.now(),
): TurnStatus {
  const updatedAt = session.statusUpdatedAt?.getTime() ?? null;
  const startedAt = run ? turnStartedAt(run) : undefined;
  const blocked = session.pendingRequestCount > 0;

  const started =
    updatedAt !== null
      ? startedAt === undefined || updatedAt >= startedAt
      : session.turnId != null && session.turnId === run?.runnerRunId;

  if (!started) {
    const overdue = startedAt !== undefined && now - startedAt >= START_TIMEOUT_MS;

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
  run: StateRun | undefined,
  session: SessionState,
  now: number,
): number | undefined {
  const times = [
    idleSettlesAt(session),
    run ? turnStartedAt(run) + START_TIMEOUT_MS : undefined,
  ].filter((time) => time !== undefined && time > now) as number[];

  return times.length > 0 ? Math.min(...times) : undefined;
}

export function hasNewerTurn(run: StateRun, session: SessionState, now = Date.now()): boolean {
  if (session.statusUpdatedAt === null) {
    // Only compare successive observations after acting on a known turn. IDs have no ordering.
    return run.runnerRunId !== null && session.turnId != null && session.turnId !== run.runnerRunId;
  }

  const actedAt = run.statusAt ?? run.deliveredAt ?? run.startedAt;

  return session.statusUpdatedAt.getTime() > actedAt && !justWentIdle(session, now);
}

// The turn identity to store on a run when openmill acts on what the session reports.
export function statusFields({
  statusUpdatedAt,
  turnId,
}: SessionState): Pick<StatePatchRunRequest, "statusAt" | "runnerRunId"> {
  if (statusUpdatedAt) {
    return { statusAt: statusUpdatedAt.getTime() };
  }

  return turnId != null ? { runnerRunId: turnId } : {};
}

export async function syncRun(
  state: WorkerStateSync,
  run: StateRun,
  session: SessionState,
): Promise<StateRun> {
  const fields = statusFields(session);

  if (
    fields.statusAt === undefined &&
    (fields.runnerRunId === undefined || fields.runnerRunId === run.runnerRunId)
  ) {
    return run;
  }

  return state.patchRun(run.id, fields);
}
