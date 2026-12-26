import {
  getJob,
  insertRun,
  latestRun,
  updateJob,
  updateRun,
  type Job,
  type NewJob,
  type NewRun,
  type Run,
} from "@openmill/db";
import type { ThreadState } from "../runner/types.ts";
import { branchState, samePath } from "../sys/git.ts";
import { isLaunching, runnerLabel, type MillContext } from "./context.ts";
import { adoptThreadPr, finishRun, waitForInput } from "./finish-run.ts";
import { completeFollowup } from "./followups.ts";
import {
  endRun,
  inEditTurn,
  inSession,
  isSessionOpenReason,
  threadBusy,
  transition,
} from "./lifecycle.ts";
import { busy, hasNewerTurn, statusFields, syncRun, turnStatus } from "./turns.ts";

const NEVER_STARTED_REASON = "the agent never started working on its prompt";

export async function applyThread(
  ctx: MillContext,
  key: number,
  thread: ThreadState,
): Promise<void> {
  const stored = getJob(ctx.db, key);

  if (!stored || stored.threadId !== thread.threadId) {
    return;
  }

  const job = syncThread(ctx, stored, thread);
  const run = latestRun(ctx.db, key);

  switch (job.state) {
    case "running":
      if (run || job.prUrl !== null) {
        await onRunning(ctx, job, run, thread);
      }

      return;
    case "needs_input":
      await onNeedsInput(ctx, job, run, thread);

      return;
    case "awaiting_push":
      if (run) {
        await onAwaitingPush(ctx, job, run, thread);
      }

      return;
    case "failed":
      await onFailed(ctx, job, run, thread);

      return;
    case "done":
      if (job.prUrl && busy(thread)) {
        if (run && !run.endedAt) {
          endRun(ctx, run, run.result ?? { status: "done" });
        }

        if (run) {
          updateRun(ctx.db, run.id, statusFields(thread));
        }

        transition(ctx, key, { from: ["done"], to: "running", fields: { blockedReason: null } });
      }
  }
}

export async function applyGoneSession(
  ctx: MillContext,
  key: number,
  threadId: string,
): Promise<void> {
  const job = getJob(ctx.db, key);

  if (!job || job.threadId !== threadId || isLaunching(ctx, key)) {
    return;
  }

  const run = latestRun(ctx.db, key);

  switch (job.state) {
    case "running":
      await finishRun(ctx, job, run, "gone");

      return;
    case "awaiting_push":
      if (run) {
        await completeIfPushed(ctx, job, run);
      }

      return;
    case "needs_input":
      if (isSessionOpenReason(job.blockedReason)) {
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
    await adoptThreadPr(ctx, job, "gone");
  }
}

function leaveOpenSession(ctx: MillContext, key: number): void {
  transition(ctx, key, { from: ["needs_input"], to: "done", fields: { blockedReason: null } });
}

function syncThread(ctx: MillContext, job: Job, thread: ThreadState): Job {
  const fields: Partial<NewJob> = {};

  if (thread.link && thread.link !== job.threadLink) {
    fields.threadLink = thread.link;
  }

  if (
    thread.worktreePath &&
    thread.worktreePath !== job.worktreePath &&
    !samePath(thread.worktreePath, job.repoPath)
  ) {
    fields.worktreePath = thread.worktreePath;
  }

  if (Object.keys(fields).length === 0) {
    return job;
  }

  updateJob(ctx.db, job.key, fields);
  ctx.emitChange();

  return { ...job, ...fields };
}

async function onRunning(
  ctx: MillContext,
  job: Job,
  run: Run | undefined,
  thread: ThreadState,
): Promise<void> {
  if (thread.statusUpdatedAt !== undefined && isLaunching(ctx, job.key)) {
    return;
  }

  switch (turnStatus(run, thread)) {
    case "waiting":
      return;
    case "never_started":
      waitForInput(ctx, job, run, NEVER_STARTED_REASON);

      return;
    case "blocked":
      if (run) {
        updateRun(ctx.db, run.id, {
          ...statusFields(thread),
          ...(thread.activeRunId === null ? {} : { runnerRunId: thread.activeRunId }),
        });
      }

      waitForInput(
        ctx,
        job,
        run,
        thread.pendingRequestReason ?? `waiting for input in ${runnerLabel(ctx, job)}`,
      );

      return;
    case "settled":
      await finishRun(ctx, job, run ? syncRun(ctx, run, thread) : undefined, thread);
  }
}

async function onAwaitingPush(
  ctx: MillContext,
  job: Job,
  run: Run,
  thread: ThreadState,
): Promise<void> {
  if (busy(thread) || thread.pendingBackgroundTasks > 0) {
    return;
  }

  await completeIfPushed(ctx, job, run, thread);
}

async function completeIfPushed(
  ctx: MillContext,
  job: Job,
  run: Run,
  thread?: ThreadState,
): Promise<void> {
  const branch = await branchState(job.worktreePath, job.branchName, run.startSha).catch(
    (error: unknown) => {
      ctx.log(`reading the branch of ${job.id} failed: ${String(error)}`);

      return undefined;
    },
  );

  if (!branch || branch.unpushed || branch.dirty) {
    return;
  }

  if (
    getJob(ctx.db, job.key)?.state !== "awaiting_push" ||
    latestRun(ctx.db, job.key)?.id !== run.id
  ) {
    return;
  }

  const updated = thread ? syncRun(ctx, run, thread) : run;

  endRun(ctx, updated, { status: "done" });
  await completeFollowup(ctx, job.key, updated);
}

async function onFailed(
  ctx: MillContext,
  job: Job,
  run: Run | undefined,
  thread: ThreadState,
): Promise<void> {
  if (!busy(thread) && !(run && hasNewerTurn(run, thread))) {
    if (!job.prUrl) {
      await adoptThreadPr(ctx, job, thread);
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

  const runnerRunId = thread.activeRunId ?? thread.latestRunId;
  const status = statusFields(thread);
  let resumed: Run | undefined;

  if (job.prUrl !== null && (run === undefined || run.kind === "feature")) {
    if (run) {
      const fields = { ...status, ...(runnerRunId ? { runnerRunId } : {}) };

      updateRun(ctx.db, run.id, fields);
      resumed = { ...run, ...fields };
    }
  } else {
    resumed = insertRun(ctx.db, {
      jobKey: job.key,
      provider: run?.provider ?? job.provider ?? null,
      model: run?.model ?? job.model ?? null,
      effort: run?.effort ?? job.effort ?? null,
      kind: run?.kind ?? "feature",
      trigger: run?.trigger ?? null,
      gate: run?.gate ?? null,
      startSha: run?.startSha ?? null,
      restack: run?.restack ?? null,
      threadId: job.threadId,
      runnerRunId,
      ...status,
    });
  }

  if (!threadBusy(thread)) {
    await finishRun(ctx, { ...job, state: "running" }, resumed, thread);
  }
}

async function onNeedsInput(
  ctx: MillContext,
  job: Job,
  run: Run | undefined,
  thread: ThreadState,
): Promise<void> {
  if (isSessionOpenReason(job.blockedReason)) {
    if (!busy(thread) && thread.pendingRequestCount === 0) {
      if (run) {
        updateRun(ctx.db, run.id, statusFields(thread));
      }

      leaveOpenSession(ctx, job.key);
    }

    return;
  }

  if (!inSession(job)) {
    if (!job.prUrl && !busy(thread) && thread.pendingRequestCount === 0) {
      await adoptThreadPr(ctx, job, thread);
    }

    return;
  }

  if (thread.pendingRequestCount > 0) {
    return;
  }

  if (busy(thread)) {
    if (run) {
      const runnerRunId = thread.activeRunId ?? thread.latestRunId;

      updateRun(ctx.db, run.id, {
        ...statusFields(thread),
        ...(!inEditTurn(job, run) ? { result: null } : {}),
        ...(runnerRunId ? { runnerRunId } : {}),
      });
    }

    transition(ctx, job.key, { from: ["needs_input"], to: "running" });

    return;
  }

  if (run && hasNewerTurn(run, thread) && thread.pendingBackgroundTasks === 0) {
    const fields: Partial<NewRun> = {
      ...statusFields(thread),
      ...(!inEditTurn(job, run) ? { result: null } : {}),
      runnerRunId: thread.latestRunId,
    };
    const updated: Run = { ...run, ...fields };

    updateRun(ctx.db, run.id, fields);

    if (transition(ctx, job.key, { from: ["needs_input"], to: "running" })) {
      await finishRun(ctx, { ...job, state: "running" }, updated, thread);
    }

    return;
  }

  if (!job.prUrl) {
    await adoptThreadPr(ctx, job, thread);
  }
}
