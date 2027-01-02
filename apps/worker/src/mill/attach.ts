import type { AttachQuery, AttachResult, SessionAttachTarget, StateJob } from "@openmill/core";
import { ApiError } from "../http/errors.ts";
import { unavailableRunnerReason } from "../runner/types.ts";
import { resolveOwnedJob } from "./actions.ts";
import { sessionRef, type MillDeps } from "./context.ts";

export async function attachJobById(
  ctx: MillDeps,
  id: string,
  { focus, ...selector }: AttachQuery = {},
): Promise<AttachResult> {
  const job = await resolveOwnedJob(ctx, id, selector, "attach");
  const { threadId } = job;
  const runner = ctx.runners[job.runner];

  if (threadId === null) {
    throw new ApiError(409, `${job.id} is ${job.state} and has no session yet`);
  }

  if (!runner) {
    throw new ApiError(409, `can't attach to ${job.id}: ${unavailableRunnerReason(job.runner)}`);
  }

  const target =
    (await runner.attachTarget?.({
      ...sessionRef(job, threadId, ctx.state.latestRun(job.key)),
      threadLink: job.threadLink,
      sessionLabel: job.sessionLabel,
    })) ?? savedTarget(job);

  if (!target) {
    throw new ApiError(409, `openmill doesn't know where the session of ${job.id} is`);
  }

  const focused =
    focus &&
    target.kind === "label" &&
    // The label is still enough to find the session by hand.
    (await runner.focus?.(threadId).catch((error: unknown) => {
      ctx.log(`focusing the session of ${job.id} failed: ${String(error)}`);

      return false;
    }));

  return { id: job.id, runner: job.runner, target, ...(focused ? { focused } : {}) };
}

function savedTarget({ threadLink, sessionLabel }: StateJob): SessionAttachTarget | null {
  if (threadLink) {
    return { kind: "url", url: threadLink };
  }

  return sessionLabel ? { kind: "label", label: sessionLabel } : null;
}
