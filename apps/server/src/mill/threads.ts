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
import { runnerLabel, type ThreadState } from "../runner/types.ts";
import { branchState, isAncestor, samePath } from "../sys/git.ts";
import type { MillDeps } from "./context.ts";
import {
  adoptBranchPr,
  finishRun,
  refreshAfterRun,
  waitForInput,
  type RefreshPr,
} from "./finish-run.ts";
import { agentRebasedOnto, completeFollowup } from "./followups.ts";
import {
  endRun,
  inEditTurn,
  inSession,
  isSessionOpenReason,
  notify,
  threadBusy,
  transition,
} from "./lifecycle.ts";
import {
  answeredTurnEnded,
  busy,
  hasNewerTurn,
  statusFields,
  syncRun,
  turnStatus,
} from "./turns.ts";

const NEVER_STARTED_REASON = "the agent never started working on its prompt";
const DISCARDED_REASON = "local changes were discarded without pushing";

export async function applyThread(
  ctx: MillDeps,
  key: number,
  thread: ThreadState,
  refreshPr: RefreshPr = async () => undefined,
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
        await onRunning(ctx, job, run, thread, refreshPr);
      }

      return;
    case "needs_input":
      await onNeedsInput(ctx, job, run, thread, refreshPr);

      return;
    case "awaiting_push":
      if (run) {
        await onAwaitingPush(ctx, job, run, thread, refreshPr);
      }

      return;
    case "failed":
      await onFailed(ctx, job, run, thread, refreshPr);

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

  switch (job.state) {
    case "running":
      await finishRun(ctx, job, run, "gone", refreshPr);

      return;
    case "awaiting_push":
      if (run) {
        await completeIfPushed(ctx, job, run, refreshPr);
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
    await adoptBranchPr(ctx, job);
  }
}

function leaveOpenSession(ctx: MillDeps, key: number): void {
  transition(ctx, key, { from: ["needs_input"], to: "done", fields: { blockedReason: null } });
}

function syncThread(ctx: MillDeps, job: Job, thread: ThreadState): Job {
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
  ctx.onChange();

  return { ...job, ...fields };
}

async function onRunning(
  ctx: MillDeps,
  job: Job,
  run: Run | undefined,
  thread: ThreadState,
  refreshPr: RefreshPr,
): Promise<void> {
  if (thread.statusUpdatedAt !== undefined && ctx.launches.isLaunching(job.key)) {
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
        thread.pendingRequestReason ?? `waiting for input in ${runnerLabel(ctx.runners, job)}`,
        true,
      );

      return;
    case "settled":
      await finishRun(ctx, job, run ? syncRun(ctx.db, run, thread) : undefined, thread, refreshPr);
  }
}

async function onAwaitingPush(
  ctx: MillDeps,
  job: Job,
  run: Run,
  thread: ThreadState,
  refreshPr: RefreshPr,
): Promise<void> {
  if (!busy(thread) && thread.pendingRequestCount === 0) {
    if (thread.pendingBackgroundTasks > 0) {
      return;
    }

    if (!hasNewerTurn(run, thread)) {
      await completeIfPushed(ctx, job, run, refreshPr, thread);

      return;
    }
  }

  if (!transition(ctx, job.key, { from: ["awaiting_push"], to: "running" })) {
    return;
  }

  // The run stays open with its gate closed, so a turn that doesn't push returns to awaiting_push.
  const updated = syncRun(ctx.db, run, thread);

  await onRunning(ctx, { ...job, state: "running" }, updated, thread, refreshPr);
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
  run: Run,
  refreshPr: RefreshPr,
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

  const discarded = await wasDiscarded(job, run);

  await refreshAfterRun(ctx, job, run, refreshPr);

  if (
    getJob(ctx.db, job.key)?.state !== "awaiting_push" ||
    latestRun(ctx.db, job.key)?.id !== run.id
  ) {
    return;
  }

  const updated = thread ? syncRun(ctx.db, run, thread) : run;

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

async function onFailed(
  ctx: MillDeps,
  job: Job,
  run: Run | undefined,
  thread: ThreadState,
  refreshPr: RefreshPr,
): Promise<void> {
  if (!busy(thread) && !(run && hasNewerTurn(run, thread))) {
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
    await finishRun(ctx, { ...job, state: "running" }, resumed, thread, refreshPr);
  }
}

async function onNeedsInput(
  ctx: MillDeps,
  job: Job,
  run: Run | undefined,
  thread: ThreadState,
  refreshPr: RefreshPr,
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
      await adoptBranchPr(ctx, job);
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

  if (run && answeredTurnEnded(run, thread) && thread.pendingBackgroundTasks === 0) {
    const fields: Partial<NewRun> = {
      ...statusFields(thread),
      ...(!inEditTurn(job, run) ? { result: null } : {}),
      runnerRunId: thread.latestRunId,
    };
    const updated: Run = { ...run, ...fields };

    updateRun(ctx.db, run.id, fields);

    if (transition(ctx, job.key, { from: ["needs_input"], to: "running" })) {
      await finishRun(ctx, { ...job, state: "running" }, updated, thread, refreshPr);
    }

    return;
  }

  if (!job.prUrl) {
    await adoptBranchPr(ctx, job);
  }
}
