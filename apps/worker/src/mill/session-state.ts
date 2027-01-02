import {
  RUNNER_LABELS,
  type StateJob,
  type StatePatchRunRequest,
  type StateRun,
} from "@openmill/core";
import { ApiClientError } from "@openmill/server/client";
import type { SessionState } from "../runner/types.ts";
import { branchState } from "../sys/git.ts";
import type { MillDeps } from "./context.ts";
import {
  adoptBranchPr,
  finishRun,
  refreshAfterRun,
  waitForInput,
  type RefreshPr,
} from "./finish-run.ts";
import { completeFollowup, wasDiscarded } from "./restack.ts";
import { dropStaleQuestion } from "./input-request.ts";
import {
  answeredFields,
  awaitsAnswer,
  awaitsOpenSession,
  endRun,
  hasOpenWork,
  inEditTurn,
  inSession,
  notify,
  transition,
  stopLeftoverTurn,
} from "./lifecycle.ts";
import { busy, hasNewerTurn, statusFields, syncRun, turnStatus } from "./turns.ts";

const NEVER_STARTED_REASON = "the agent never started working on its prompt";
const DISCARDED_REASON = "local changes were discarded without pushing";

export async function applySession(
  ctx: MillDeps,
  key: number,
  session: SessionState,
  refreshPr: RefreshPr = async () => undefined,
): Promise<void> {
  const job = ctx.state.getJob(key);

  if (!job || job.threadId !== session.threadId) {
    return;
  }

  // An agent can report idle, or ask for trust or a sign-in, before it reads its prompt.
  if (job.takeover && session.status !== "idle" && session.pendingRequestCount === 0) {
    await ctx.state.patchJob(key, { takeover: null });
  }

  const run = ctx.state.latestRun(key);

  switch (job.state) {
    case "running":
      if (run || job.prUrl !== null) {
        await onRunning(ctx, job, run, session, refreshPr);
      }

      return;
    case "needs_input":
      await onNeedsInput(ctx, job, run, session, refreshPr);

      return;
    case "awaiting_push":
      await onAwaitingPush(ctx, job, run, session, refreshPr);

      return;
    case "failed":
      await onFailed(ctx, job, run, session, refreshPr);

      return;
    case "done":
      await onDone(ctx, job, run, session, refreshPr);
  }
}

// Whether a done job's agent asked a question in a turn that ended before openmill saw it working.
function askedUnseen(job: StateJob, run: StateRun | undefined, session: SessionState): boolean {
  return (
    job.pendingInputReason !== null &&
    !hasOpenWork(session) &&
    (run === undefined || hasNewerTurn(run, session))
  );
}

export async function applyGoneSession(
  ctx: MillDeps,
  key: number,
  threadId: string,
  refreshPr: RefreshPr = async () => undefined,
): Promise<void> {
  await stopLeftoverTurn(ctx, key, threadId);

  const job = ctx.state.getJob(key);

  if (!job || job.threadId !== threadId || ctx.launches.isLaunching(key)) {
    return;
  }

  const run = ctx.state.latestRun(key);

  // The agent asked a question, and its session closed before openmill saw the turn.
  if (job.pendingInputReason !== null && !awaitsAnswer(job)) {
    const moved =
      job.state === "failed"
        ? await resumeFailedRun(ctx, job, run)
        : (await transition(ctx, key, {
              from: ["needs_input", "awaiting_push", "done"],
              to: "running",
            }))
          ? run
          : "not_moved";

    if (moved !== "not_moved") {
      await finishRun(ctx, { ...job, state: "running" }, moved, "gone", refreshPr);

      return;
    }
  }

  switch (job.state) {
    case "running":
      await finishRun(ctx, job, run, "gone", refreshPr);

      return;
    case "awaiting_push":
      await completeIfPushed(ctx, job, run, refreshPr);

      return;
    case "needs_input":
      if (awaitsOpenSession(job)) {
        await leaveOpenSession(ctx, key);

        return;
      }

      break;
    case "failed":
      break;
    default:
      return;
  }

  if (!job.prUrl) {
    await adoptBranchPr(ctx, job);
  }
}

async function leaveOpenSession(ctx: MillDeps, key: number): Promise<void> {
  await transition(ctx, key, {
    from: ["needs_input"],
    to: "done",
    fields: { blockedReason: null },
  });
}

async function onRunning(
  ctx: MillDeps,
  job: StateJob,
  run: StateRun | undefined,
  session: SessionState,
  refreshPr: RefreshPr,
): Promise<void> {
  if (ctx.launches.isLaunching(job.key)) {
    return;
  }

  switch (turnStatus(run, session)) {
    case "waiting":
      return;
    case "never_started":
      await waitForInput(ctx, job, run, NEVER_STARTED_REASON);

      return;
    case "blocked": {
      const synced = run ? await syncRun(ctx.state, run, session) : undefined;

      await waitForInput(
        ctx,
        job,
        synced,
        session.pendingRequestReason ?? `waiting for input in ${RUNNER_LABELS[job.runner]}`,
      );

      return;
    }
    case "settled":
      await finishRun(
        ctx,
        job,
        run ? await syncRun(ctx.state, run, session) : undefined,
        session,
        refreshPr,
      );
  }
}

async function onAwaitingPush(
  ctx: MillDeps,
  job: StateJob,
  run: StateRun | undefined,
  session: SessionState,
  refreshPr: RefreshPr,
): Promise<void> {
  if (!busy(session) && session.pendingRequestCount === 0) {
    if (session.pendingBackgroundTasks > 0) {
      return;
    }

    // A job adopted without a run has no last turn to compare with, so only a question tells.
    if (run ? !hasNewerTurn(run, session) : job.pendingInputReason === null) {
      if (job.pendingInputReason !== null && !(await dropStaleQuestion(ctx, job, run))) {
        return;
      }

      await completeIfPushed(ctx, job, run, refreshPr, session);

      return;
    }
  }

  if (!(await transition(ctx, job.key, { from: ["awaiting_push"], to: "running" }))) {
    return;
  }

  // An open run keeps its gate closed, so a turn that doesn't push returns to awaiting_push.
  const updated = run ? await syncRun(ctx.state, run, session) : undefined;

  await onRunning(ctx, { ...job, state: "running" }, updated, session, refreshPr);
}

async function completeIfPushed(
  ctx: MillDeps,
  job: StateJob,
  run: StateRun | undefined,
  refreshPr: RefreshPr,
  session?: SessionState,
): Promise<void> {
  const branch = await branchState(job.worktreePath, job.branchName, run?.startSha ?? null).catch(
    (error: unknown) => {
      ctx.log(`reading the branch of ${job.id} failed: ${String(error)}`);

      return undefined;
    },
  );

  if (!branch || branch.unpushed || branch.dirty) {
    return;
  }

  // Without an open run, the commits came from a turn the user started on a finished job.
  const openRun = run?.endedAt === null ? run : undefined;
  let discarded = false;

  if (openRun) {
    discarded = await wasDiscarded(job, openRun);
    await refreshAfterRun(ctx, job, openRun, refreshPr);
  }

  const current = ctx.state.getJob(job.key);

  if (
    current?.state !== "awaiting_push" ||
    current.pendingInputReason !== null ||
    ctx.state.latestRun(job.key)?.id !== run?.id
  ) {
    return;
  }

  if (!openRun) {
    await transition(ctx, job.key, { from: ["awaiting_push"], to: "done" });

    return;
  }

  const updated = session ? await syncRun(ctx.state, openRun, session) : openRun;

  if (discarded) {
    await endRun(ctx, updated, { status: "needs_input", reason: DISCARDED_REASON });
    await transition(ctx, job.key, {
      from: ["awaiting_push"],
      to: "needs_input",
      fields: { blockedReason: DISCARDED_REASON },
    });
    notify(ctx, job.key, "awaiting_push", "needs_input", DISCARDED_REASON);

    return;
  }

  await endRun(ctx, updated, { status: "done" });
  await completeFollowup(ctx, job.key, updated);
}

// A failed run is over, so its work goes on in a new one atomically with failed -> running.
// A feature run whose PR is open has nothing left to track, so the turn counts as an edit instead.
async function resumeFailedRun(
  ctx: MillDeps,
  job: StateJob,
  run: StateRun | undefined,
  session?: SessionState,
): Promise<StateRun | undefined | "not_moved"> {
  if (job.prUrl !== null && (run === undefined || run.kind === "feature")) {
    const moved = await transition(ctx, job.key, {
      from: ["failed"],
      to: "running",
      fields: { blockedReason: null },
    });

    if (!moved) {
      return "not_moved";
    }

    return run && session ? syncRun(ctx.state, run, session) : run;
  }

  try {
    return await ctx.state.createRun(job.key, {
      setState: "running",
      agent: run?.agent ?? job.agent ?? null,
      model: run?.model ?? job.model ?? null,
      effort: run?.effort ?? job.effort ?? null,
      kind: run?.kind ?? "feature",
      trigger: run?.trigger ?? null,
      gate: run?.gate ?? null,
      startSha: run?.startSha ?? null,
      restack: run?.restack ?? null,
      threadId: job.threadId,
      ...(session ? statusFields(session) : {}),
    });
  } catch (error) {
    if (error instanceof ApiClientError && (error.status === 404 || error.status === 409)) {
      return "not_moved";
    }

    throw error;
  }
}

async function onFailed(
  ctx: MillDeps,
  job: StateJob,
  run: StateRun | undefined,
  session: SessionState,
  refreshPr: RefreshPr,
): Promise<void> {
  if (!busy(session) && !(run && hasNewerTurn(run, session))) {
    if (!job.prUrl) {
      await adoptBranchPr(ctx, job);
    }

    return;
  }

  const resumed = await resumeFailedRun(ctx, job, run, session);

  if (resumed === "not_moved") {
    return;
  }

  if (!hasOpenWork(session)) {
    await finishRun(ctx, { ...job, state: "running" }, resumed, session, refreshPr);
  }
}

async function onDone(
  ctx: MillDeps,
  job: StateJob,
  run: StateRun | undefined,
  session: SessionState,
  refreshPr: RefreshPr,
): Promise<void> {
  if (!job.prUrl) {
    return;
  }

  if (!busy(session) && !askedUnseen(job, run, session)) {
    if (job.pendingInputReason !== null && (await dropStaleQuestion(ctx, job, run))) {
      ctx.onSchedule();
    }

    return;
  }

  if (run && !run.endedAt) {
    await endRun(ctx, run, run.result ?? { status: "done" });
  }

  if (run) {
    await syncRun(ctx.state, run, session);
  }

  if (
    !(await transition(ctx, job.key, {
      from: ["done"],
      to: "running",
      fields: { blockedReason: null },
    }))
  ) {
    return;
  }

  if (!busy(session)) {
    await finishRun(
      ctx,
      { ...job, state: "running" },
      ctx.state.latestRun(job.key),
      session,
      refreshPr,
    );
  }
}

async function onNeedsInput(
  ctx: MillDeps,
  job: StateJob,
  run: StateRun | undefined,
  session: SessionState,
  refreshPr: RefreshPr,
): Promise<void> {
  if (awaitsOpenSession(job)) {
    if (!busy(session) && session.pendingRequestCount === 0) {
      if (run) {
        await syncRun(ctx.state, run, session);
      }

      await leaveOpenSession(ctx, job.key);
    }

    return;
  }

  if (!inSession(job)) {
    if (!job.prUrl && !busy(session) && session.pendingRequestCount === 0) {
      await adoptBranchPr(ctx, job);
    }

    return;
  }

  if (session.pendingRequestCount > 0) {
    return;
  }

  if (busy(session)) {
    if (run) {
      const patch: StatePatchRunRequest = {
        ...statusFields(session),
        ...(!inEditTurn(job, run) ? { result: null } : {}),
      };

      if (Object.keys(patch).length > 0) {
        await ctx.state.patchRun(run.id, patch);
      }
    }

    await transition(ctx, job.key, {
      from: ["needs_input"],
      to: "running",
      fields: answeredFields(job),
    });

    return;
  }

  // An agent that was only restored also reports idle, which must not count as an answer.
  const onlyIdle = awaitsAnswer(job) && session.status === "idle";

  if (run && !onlyIdle && hasNewerTurn(run, session) && session.pendingBackgroundTasks === 0) {
    const patch: StatePatchRunRequest = {
      ...statusFields(session),
      ...(!inEditTurn(job, run) ? { result: null } : {}),
    };
    const updated = Object.keys(patch).length > 0 ? await ctx.state.patchRun(run.id, patch) : run;

    if (
      await transition(ctx, job.key, {
        from: ["needs_input"],
        to: "running",
        fields: answeredFields(job),
      })
    ) {
      await finishRun(ctx, { ...job, state: "running" }, updated, session, refreshPr);
    }

    return;
  }

  if (!job.prUrl) {
    await adoptBranchPr(ctx, job);
  }
}
