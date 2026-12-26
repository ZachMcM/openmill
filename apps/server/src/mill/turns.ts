import { updateRun, type Run } from "@openmill/db";
import type { ThreadState } from "../runner/types.ts";
import type { MillContext } from "./context.ts";

const SETTLE_GRACE_MS = 15_000;
const REGISTERED_GRACE_MS = 3_000;

export function busy(thread: ThreadState): boolean {
  return thread.status === "running" || thread.activeRunId !== null;
}

// A runner can report a thread idle for a moment after start or send, before the new run registers.
export function settled(run: Run | undefined, thread: ThreadState): boolean {
  if (!run) {
    return !busy(thread) && thread.pendingBackgroundTasks === 0;
  }

  const registered = run.runnerRunId !== null && thread.latestRunId === run.runnerRunId;
  const elapsed = Date.now() - run.startedAt.getTime();

  return (
    elapsed >= (registered ? REGISTERED_GRACE_MS : SETTLE_GRACE_MS) &&
    !busy(thread) &&
    thread.pendingBackgroundTasks === 0
  );
}

export function hasNewerTurn(run: Run, thread: ThreadState): boolean {
  return (
    run.runnerRunId !== null &&
    thread.latestRunId !== null &&
    thread.latestRunId !== run.runnerRunId
  );
}

export function syncRunId(ctx: MillContext, run: Run, thread: ThreadState): Run {
  if (thread.latestRunId === null || thread.latestRunId === run.runnerRunId) {
    return run;
  }

  updateRun(ctx.db, run.id, { runnerRunId: thread.latestRunId });

  return { ...run, runnerRunId: thread.latestRunId };
}
