import {
  editTurnOutcome,
  followupOutcome,
  triggerCleared,
  type BranchState,
  type FollowupOutcome,
} from "@openmill/core";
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
import { branchState, git, samePath, withRepoLock } from "../sys/git.ts";
import type { DiscoveredPr } from "../github/discover.ts";
import type { ThreadState } from "../runner/types.ts";
import type { MillContext } from "./context.ts";
import { completeFollowup } from "./followups.ts";
import { adoptPr } from "./pr-events.ts";
import {
  SESSION_OPEN_REASON,
  awaitPush,
  endRun,
  fail,
  findPr,
  inEditTurn,
  inSession,
  notify,
  transition,
} from "./lifecycle.ts";

const SETTLE_GRACE_MS = 15_000;
const REGISTERED_GRACE_MS = 3_000;

export const WAITING_REASON = "waiting for input in T3 Code";
export const INTERACTIVE_READY_REASON = "interactive session ready in T3 Code";
export const NO_DRAFT_REASON = "the agent stopped without opening a draft PR";
const UNPUSHED_REASON = "the agent stopped without pushing its changes";
const EDIT_UNPUSHED_REASON = "the agent stopped with uncommitted or unpushed edits";

const FAILED_STATUSES = ["error", "failed"];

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

        transition(ctx, key, { from: ["done"], to: "running", fields: { blockedReason: null } });
      }
  }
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

function busy(thread: ThreadState): boolean {
  return thread.status === "running" || thread.activeRunId !== null;
}

// T3 can report a thread idle for a moment after start or send, before the new run registers.
function settled(run: Run | undefined, thread: ThreadState): boolean {
  if (!run) {
    return !busy(thread) && thread.pendingBackgroundTasks === 0;
  }

  const registered = run.t3RunId !== null && thread.latestRunId === run.t3RunId;
  const elapsed = Date.now() - run.startedAt.getTime();

  return (
    elapsed >= (registered ? REGISTERED_GRACE_MS : SETTLE_GRACE_MS) &&
    !busy(thread) &&
    thread.pendingBackgroundTasks === 0
  );
}

function hasNewerTurn(run: Run, thread: ThreadState): boolean {
  return run.t3RunId !== null && thread.latestRunId !== null && thread.latestRunId !== run.t3RunId;
}

function syncRunId(ctx: MillContext, run: Run, thread: ThreadState): Run {
  if (thread.latestRunId === null || thread.latestRunId === run.t3RunId) {
    return run;
  }

  updateRun(ctx.db, run.id, { t3RunId: thread.latestRunId });

  return { ...run, t3RunId: thread.latestRunId };
}

async function onRunning(
  ctx: MillContext,
  job: Job,
  run: Run | undefined,
  thread: ThreadState,
): Promise<void> {
  if (thread.pendingRequestCount > 0) {
    if (run && thread.activeRunId !== null && thread.activeRunId !== run.t3RunId) {
      updateRun(ctx.db, run.id, { t3RunId: thread.activeRunId });
    }

    waitForInput(ctx, job, run, WAITING_REASON);

    return;
  }

  if (!settled(run, thread)) {
    return;
  }

  await finishRun(ctx, job, run ? syncRunId(ctx, run, thread) : undefined, thread);
}

async function finishRun(
  ctx: MillContext,
  job: Job,
  run: Run | undefined,
  thread: ThreadState,
): Promise<void> {
  if (thread.error || FAILED_STATUSES.includes(thread.status)) {
    fail(ctx, job.key, run, thread.error ?? `the T3 Code thread ${thread.status}`);

    return;
  }

  if (inEditTurn(job, run)) {
    if ((await readOutcome(ctx, job, run, editTurnOutcome)) === "done") {
      transition(ctx, job.key, { from: ["running"], to: "done", fields: { blockedReason: null } });
    } else {
      waitForInput(ctx, job, run, EDIT_UNPUSHED_REASON);
    }

    return;
  }

  if (!run) {
    return;
  }

  if (run.kind === "feature") {
    if (await adoptThreadPr(ctx, job, thread)) {
      return;
    }

    if (job.interactive) {
      pauseForInput(ctx, job, run, INTERACTIVE_READY_REASON);
    } else {
      waitForInput(ctx, job, run, NO_DRAFT_REASON);
    }

    return;
  }

  const outcome: FollowupOutcome = await readOutcome(ctx, job, run, (branch) =>
    followupOutcome(branch, run.gate === "closed"),
  );

  if (outcome === "done" || (outcome === "needs_input" && (await nothingToFix(ctx, job, run)))) {
    endRun(ctx, run, { status: "done" });
    await completeFollowup(ctx, job.key, run);
  } else if (outcome === "awaiting_push") {
    awaitPush(ctx, job.key);
  } else {
    waitForInput(ctx, job, run, UNPUSHED_REASON);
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

  const updated = syncRunId(ctx, run, thread);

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

  const t3RunId = thread.activeRunId ?? thread.latestRunId;
  let resumed: Run | undefined;

  if (job.prUrl !== null && (run === undefined || run.kind === "feature")) {
    if (run && t3RunId && t3RunId !== run.t3RunId) {
      updateRun(ctx.db, run.id, { t3RunId });
      resumed = { ...run, t3RunId };
    } else {
      resumed = run;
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
      t3RunId,
    });
  }

  if (!busy(thread) && thread.pendingBackgroundTasks === 0) {
    await finishRun(ctx, { ...job, state: "running" }, resumed, thread);
  }
}

async function onNeedsInput(
  ctx: MillContext,
  job: Job,
  run: Run | undefined,
  thread: ThreadState,
): Promise<void> {
  if (job.blockedReason === SESSION_OPEN_REASON) {
    if (!busy(thread) && thread.pendingRequestCount === 0) {
      transition(ctx, job.key, {
        from: ["needs_input"],
        to: "done",
        fields: { blockedReason: null },
      });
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
      const t3RunId = thread.activeRunId ?? thread.latestRunId;
      const fields: Partial<NewRun> = {
        ...(!inEditTurn(job, run) ? { result: null } : {}),
        ...(t3RunId ? { t3RunId } : {}),
      };

      if (Object.keys(fields).length > 0) {
        updateRun(ctx.db, run.id, fields);
      }
    }

    transition(ctx, job.key, { from: ["needs_input"], to: "running" });

    return;
  }

  if (run && hasNewerTurn(run, thread) && thread.pendingBackgroundTasks === 0) {
    const fields: Partial<NewRun> = {
      ...(!inEditTurn(job, run) ? { result: null } : {}),
      t3RunId: thread.latestRunId,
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

async function adoptThreadPr(ctx: MillContext, job: Job, thread: ThreadState): Promise<boolean> {
  const pr: DiscoveredPr | undefined = thread.linkedPullRequestUrl
    ? { url: thread.linkedPullRequestUrl, state: "OPEN" }
    : await findPr(ctx, job);

  return pr !== undefined && (await adoptPr(ctx, job, pr));
}

function pauseForInput(ctx: MillContext, job: Job, run: Run | undefined, reason: string): boolean {
  if (
    !transition(ctx, job.key, {
      from: ["running"],
      to: "needs_input",
      fields: { blockedReason: null },
    })
  ) {
    return false;
  }

  if (run && !run.endedAt) {
    updateRun(ctx.db, run.id, { result: { status: "needs_input", reason } });
  }

  return true;
}

function waitForInput(ctx: MillContext, job: Job, run: Run | undefined, reason: string): void {
  if (pauseForInput(ctx, job, run, reason)) {
    notify(ctx, job.key, "running", "needs_input", reason);
  }
}

async function readOutcome<T extends string>(
  ctx: MillContext,
  job: Job,
  run: Run | undefined,
  decide: (branch: BranchState) => T | "needs_input",
): Promise<T | "needs_input"> {
  try {
    await withRepoLock(job.repoPath, () =>
      git(job.worktreePath, ["fetch", "origin", job.branchName]),
    ).catch((error: unknown) => ctx.log(`fetching ${job.branchName} failed: ${String(error)}`));

    return decide(await branchState(job.worktreePath, job.branchName, run?.startSha ?? null));
  } catch (error) {
    ctx.log(`reading the branch of ${job.id} failed: ${String(error)}`);

    return "needs_input";
  }
}

async function nothingToFix(ctx: MillContext, job: Job, run: Run): Promise<boolean> {
  if (!run.trigger) {
    return false;
  }

  try {
    const observation = await ctx.refresh(job);

    return observation !== undefined && triggerCleared(run.trigger, observation);
  } catch (error) {
    ctx.log(`refreshing the PR of ${job.id} failed: ${String(error)}`);

    return false;
  }
}
