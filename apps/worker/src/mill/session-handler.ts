import type { JobState } from "@openmill/core";
import type { TrackedJob } from "../runner/session-watcher.ts";
import type { SessionLookup } from "../runner/types.ts";
import type { MillDeps } from "./context.ts";
import type { RefreshPr } from "./finish-run.ts";
import { applyGoneSession, applySession } from "./session-state.ts";

const ALWAYS_STOPPED_STATES: readonly JobState[] = ["running", "needs_input"];

type SessionJob = Pick<TrackedJob, "key" | "threadId">;

// Handles what the session watcher finds. When this throws, the watcher tries again.
export function createSessionHandler(ctx: MillDeps, refreshPr?: RefreshPr) {
  const seenOpen = new Set<string>();

  // A turn can outlive the tab the user closed. In the other states, a tab that was already closed
  // when the worker started is left alone, because the user may have picked its session up elsewhere.
  async function stopLeftoverTurn({ key, threadId }: SessionJob): Promise<void> {
    const job = ctx.state.getJob(key);

    if (job?.threadId !== threadId || ctx.launches.isLaunching(key)) {
      return;
    }

    if (ALWAYS_STOPPED_STATES.includes(job.state) || seenOpen.has(threadId)) {
      await ctx.runners[job.runner]?.stopTurn?.({ ...job, threadId });
      seenOpen.delete(threadId);
    }
  }

  return async (job: SessionJob, session: SessionLookup): Promise<void> => {
    if (session === "gone") {
      await stopLeftoverTurn(job);
      await applyGoneSession(ctx, job.key, job.threadId, refreshPr);
    } else {
      seenOpen.add(job.threadId);
      await applySession(ctx, job.key, session, refreshPr);
    }
  };
}
