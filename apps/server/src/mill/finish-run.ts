import {
  editTurnOutcome,
  followupOutcome,
  triggerCleared,
  type BranchState,
  type FollowupOutcome,
  type PrObservation,
} from "@openmill/core";
import { getJob, updateRun, type Job, type Run } from "@openmill/db";
import { runnerLabel, type ThreadState } from "../runner/types.ts";
import { branchState, git, withRepoLock } from "../sys/git.ts";
import type { MillDeps } from "./context.ts";
import { completeFollowup } from "./followups.ts";
import { awaitPush, endRun, fail, findPr, inEditTurn, notify, transition } from "./lifecycle.ts";
import { adoptPr } from "./pr-events.ts";

const NO_DRAFT_REASON = "the agent stopped without opening a draft PR";
const UNPUSHED_REASON = "the agent stopped without pushing its changes";
const EDIT_UNPUSHED_REASON = "the agent stopped with uncommitted or unpushed edits";

const FAILED_STATUSES = ["error", "failed"];

const EXITED_REASON = "the agent exited";

export type RefreshPr = (job: Job) => Promise<PrObservation | undefined>;

export function interactiveReadyReason(runner: string): string {
  return `interactive session ready in ${runner}`;
}

export async function finishRun(
  ctx: MillDeps,
  job: Job,
  run: Run | undefined,
  thread: ThreadState | "gone",
  refreshPr: RefreshPr,
): Promise<void> {
  if (thread !== "gone" && (thread.error || FAILED_STATUSES.includes(thread.status))) {
    fail(
      ctx,
      job.key,
      run,
      thread.error ?? `the ${runnerLabel(ctx.runners, job)} thread ${thread.status}`,
    );

    return;
  }

  const stopShort = async (reason: string) => {
    if (thread !== "gone") {
      waitForInput(ctx, job, run, reason);

      return;
    }

    const exited = await exitReason(ctx, job, run);

    if (onSameSession(ctx, job)) {
      fail(ctx, job.key, run, exited);
    }
  };

  if (inEditTurn(job, run)) {
    const outcome = await readOutcome(ctx, job, run, editTurnOutcome);

    if (!onSameSession(ctx, job)) {
      return;
    }

    if (outcome === "done") {
      transition(ctx, job.key, { from: ["running"], to: "done", fields: { blockedReason: null } });
    } else {
      await stopShort(EDIT_UNPUSHED_REASON);
    }

    return;
  }

  if (!run) {
    return;
  }

  if (run.kind === "feature") {
    if ((await adoptBranchPr(ctx, job)) || !onSameSession(ctx, job)) {
      return;
    }

    if (job.interactive && thread !== "gone") {
      pauseForInput(ctx, job, run, interactiveReadyReason(runnerLabel(ctx.runners, job)));
    } else {
      await stopShort(NO_DRAFT_REASON);
    }

    return;
  }

  const outcome: FollowupOutcome = await readOutcome(ctx, job, run, (branch) =>
    followupOutcome(branch, run.gate === "closed"),
  );

  const finished =
    outcome === "done" ||
    (outcome === "needs_input" && (await nothingToFix(ctx, job, run, refreshPr)));

  if (!onSameSession(ctx, job)) {
    return;
  }

  if (finished) {
    endRun(ctx, run, { status: "done" });
    await completeFollowup(ctx, job.key, run);
  } else if (outcome === "awaiting_push") {
    awaitPush(ctx, job.key);
  } else {
    await stopShort(UNPUSHED_REASON);
  }
}

async function exitReason(ctx: MillDeps, job: Job, run: Run | undefined): Promise<string> {
  const reason =
    job.threadId === null
      ? undefined
      : await ctx.runners[job.runner]
          ?.exitReason?.({
            threadId: job.threadId,
            provider: run?.provider ?? job.provider,
            jobId: job.id,
          })
          .catch(() => undefined);

  return reason ?? EXITED_REASON;
}

// A thread can link PRs from other branches, so only a PR found by the job's branch is adopted.
export async function adoptBranchPr(ctx: MillDeps, job: Job): Promise<boolean> {
  const pr = await findPr(ctx, job);

  return pr !== undefined && onSameSession(ctx, job) && (await adoptPr(ctx, job, pr));
}

// add --force can drop the session and re-queue the job while a check awaits git or GitHub.
function onSameSession(ctx: MillDeps, job: Job): boolean {
  return getJob(ctx.db, job.key)?.threadId === job.threadId;
}

function pauseForInput(
  ctx: MillDeps,
  job: Job,
  run: Run | undefined,
  reason: string,
  midTurn = false,
): boolean {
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
    updateRun(ctx.db, run.id, {
      result: { status: "needs_input", reason, ...(midTurn ? { midTurn } : {}) },
    });
  }

  return true;
}

export function waitForInput(
  ctx: MillDeps,
  job: Job,
  run: Run | undefined,
  reason: string,
  midTurn = false,
): void {
  if (pauseForInput(ctx, job, run, reason, midTurn)) {
    notify(ctx, job.key, "running", "needs_input", reason);
  }
}

async function readOutcome<T extends string>(
  ctx: MillDeps,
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

async function nothingToFix(
  ctx: MillDeps,
  job: Job,
  run: Run,
  refreshPr: RefreshPr,
): Promise<boolean> {
  if (!run.trigger) {
    return false;
  }

  try {
    const observation = await refreshPr(job);

    return observation !== undefined && triggerCleared(run.trigger, observation);
  } catch (error) {
    ctx.log(`refreshing the PR of ${job.id} failed: ${String(error)}`);

    return false;
  }
}
