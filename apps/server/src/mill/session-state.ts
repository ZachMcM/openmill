import { RUNNER_LABELS } from "@openmill/core";
import {
  getJob,
  insertRun,
  latestRun,
  updateJob,
  updateRun,
  type Job,
  type NewRun,
  type Run,
} from "@openmill/db";
import type { SessionState } from "../runner/types.ts";
import { branchState, isAncestor } from "../sys/git.ts";
import type { MillDeps } from "./context.ts";
import {
  adoptBranchPr,
  finishRun,
  refreshAfterRun,
  waitForInput,
  type RefreshPr,
} from "./finish-run.ts";
import { agentRebasedOnto, completeFollowup } from "./followups.ts";
import { dropStaleQuestion } from "./input-request.ts";
import {
  answeredFields,
  awaitsAnswer,
  awaitsOpenSession,
  endRun,
  inEditTurn,
  inSession,
  notify,
  hasOpenWork,
  transition,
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
  const job = getJob(ctx.db, key);

  if (!job || job.threadId !== session.threadId) {
    return;
  }

  // An agent can report idle, or ask for trust or a sign-in, before it reads its prompt.
  if (job.takeover && session.status !== "idle" && session.pendingRequestCount === 0) {
    updateJob(ctx.db, key, { takeover: false });
  }

  const run = latestRun(ctx.db, key);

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
function askedUnseen(job: Job, run: Run | undefined, session: SessionState): boolean {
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
  const job = getJob(ctx.db, key);

  if (!job || job.threadId !== threadId || ctx.launches.isLaunching(key)) {
    return;
  }

  const run = latestRun(ctx.db, key);

  // The agent asked a question, and its session closed before openmill saw the turn.
  if (
    job.pendingInputReason !== null &&
    !awaitsAnswer(job) &&
    transition(ctx, key, {
      from: ["needs_input", "awaiting_push", "done", "failed"],
      to: "running",
    })
  ) {
    const asking = job.state === "failed" ? resumeFailedRun(ctx, job, run) : run;

    await finishRun(ctx, { ...job, state: "running" }, asking, "gone", refreshPr);

    return;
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
        leaveOpenSession(ctx, key);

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

function leaveOpenSession(ctx: MillDeps, key: number): void {
  transition(ctx, key, { from: ["needs_input"], to: "done", fields: { blockedReason: null } });
}

async function onRunning(
  ctx: MillDeps,
  job: Job,
  run: Run | undefined,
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
      waitForInput(ctx, job, run, NEVER_STARTED_REASON);

      return;
    case "blocked":
      if (run) {
        updateRun(ctx.db, run.id, statusFields(session));
      }

      waitForInput(
        ctx,
        job,
        run,
        session.pendingRequestReason ?? `waiting for input in ${RUNNER_LABELS[job.runner]}`,
      );

      return;
    case "settled":
      await finishRun(
        ctx,
        job,
        run ? syncRun(ctx.db, run, session) : undefined,
        session,
        refreshPr,
      );
  }
}

async function onAwaitingPush(
  ctx: MillDeps,
  job: Job,
  run: Run | undefined,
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

  if (!transition(ctx, job.key, { from: ["awaiting_push"], to: "running" })) {
    return;
  }

  // An open run keeps its gate closed, so a turn that doesn't push returns to awaiting_push.
  const updated = run && syncRun(ctx.db, run, session);

  await onRunning(ctx, { ...job, state: "running" }, updated, session, refreshPr);
}

// A clean branch with nothing left to push can also mean the user threw the run's commits away.
async function wasDiscarded(job: Job, run: Run): Promise<boolean> {
  if (!run.startSha) {
    return false;
  }

  if (await isAncestor(job.worktreePath, "HEAD", run.startSha)) {
    return true;
  }

  // The remote can move during the run, so a reset can also land on a commit past startSha.
  const restack = run.restack ?? job.restack;

  return (
    run.kind === "restack" &&
    restack !== null &&
    (await agentRebasedOnto(job, restack, run.startSha)) === undefined
  );
}

async function completeIfPushed(
  ctx: MillDeps,
  job: Job,
  run: Run | undefined,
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

  const current = getJob(ctx.db, job.key);

  if (
    current?.state !== "awaiting_push" ||
    current.pendingInputReason !== null ||
    latestRun(ctx.db, job.key)?.id !== run?.id
  ) {
    return;
  }

  if (!openRun) {
    transition(ctx, job.key, { from: ["awaiting_push"], to: "done" });

    return;
  }

  const updated = session ? syncRun(ctx.db, openRun, session) : openRun;

  if (discarded) {
    endRun(ctx, updated, { status: "needs_input", reason: DISCARDED_REASON });
    transition(ctx, job.key, {
      from: ["awaiting_push"],
      to: "needs_input",
      fields: { blockedReason: DISCARDED_REASON },
    });
    notify(ctx, job.key, "awaiting_push", "needs_input", DISCARDED_REASON);

    return;
  }

  endRun(ctx, updated, { status: "done" });
  await completeFollowup(ctx, job.key, updated);
}

// A failed run is over, so its work goes on in a new one. A feature run whose PR is open has nothing
// left to track, so the turn counts as an edit instead.
function resumeFailedRun(
  ctx: MillDeps,
  job: Job,
  run: Run | undefined,
  session?: SessionState,
): Run | undefined {
  if (job.prUrl !== null && (run === undefined || run.kind === "feature")) {
    return run && session ? syncRun(ctx.db, run, session) : run;
  }

  return insertRun(ctx.db, {
    jobKey: job.key,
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
}

async function onFailed(
  ctx: MillDeps,
  job: Job,
  run: Run | undefined,
  session: SessionState,
  refreshPr: RefreshPr,
): Promise<void> {
  if (!busy(session) && !(run && hasNewerTurn(run, session))) {
    if (!job.prUrl) {
      await adoptBranchPr(ctx, job);
    }

    return;
  }

  if (
    !transition(ctx, job.key, {
      from: ["failed"],
      to: "running",
      fields: { blockedReason: null },
    })
  ) {
    return;
  }

  const resumed = resumeFailedRun(ctx, job, run, session);

  if (!hasOpenWork(session)) {
    await finishRun(ctx, { ...job, state: "running" }, resumed, session, refreshPr);
  }
}

async function onDone(
  ctx: MillDeps,
  job: Job,
  run: Run | undefined,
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
    endRun(ctx, run, run.result ?? { status: "done" });
  }

  if (run) {
    updateRun(ctx.db, run.id, statusFields(session));
  }

  if (
    !transition(ctx, job.key, {
      from: ["done"],
      to: "running",
      fields: { blockedReason: null },
    })
  ) {
    return;
  }

  if (!busy(session)) {
    await finishRun(
      ctx,
      { ...job, state: "running" },
      latestRun(ctx.db, job.key),
      session,
      refreshPr,
    );
  }
}

async function onNeedsInput(
  ctx: MillDeps,
  job: Job,
  run: Run | undefined,
  session: SessionState,
  refreshPr: RefreshPr,
): Promise<void> {
  if (awaitsOpenSession(job)) {
    if (!busy(session) && session.pendingRequestCount === 0) {
      if (run) {
        updateRun(ctx.db, run.id, statusFields(session));
      }

      leaveOpenSession(ctx, job.key);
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
      updateRun(ctx.db, run.id, {
        ...statusFields(session),
        ...(!inEditTurn(job, run) ? { result: null } : {}),
      });
    }

    transition(ctx, job.key, {
      from: ["needs_input"],
      to: "running",
      fields: answeredFields(job),
    });

    return;
  }

  // An agent that was only restored also reports idle, which must not count as an answer.
  const onlyIdle = awaitsAnswer(job) && session.status === "idle";

  if (run && !onlyIdle && hasNewerTurn(run, session) && session.pendingBackgroundTasks === 0) {
    const fields: Partial<NewRun> = {
      ...statusFields(session),
      ...(!inEditTurn(job, run) ? { result: null } : {}),
    };
    const updated: Run = { ...run, ...fields };

    updateRun(ctx.db, run.id, fields);

    if (
      transition(ctx, job.key, {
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
