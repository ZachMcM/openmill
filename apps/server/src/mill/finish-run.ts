import {
  editTurnOutcome,
  followupOutcome,
  triggerCleared,
  type BranchState,
  type FollowupOutcome,
} from "@openmill/core";
import { getJob, updateRun, type Job, type Run } from "@openmill/db";
import type { DiscoveredPr } from "../github/discover.ts";
import type { ThreadState } from "../runner/types.ts";
import { branchState, git, withRepoLock } from "../sys/git.ts";
import { runnerLabel, type MillContext } from "./context.ts";
import { completeFollowup } from "./followups.ts";
import { awaitPush, endRun, fail, findPr, inEditTurn, notify, transition } from "./lifecycle.ts";
import { adoptPr } from "./pr-events.ts";

const NO_DRAFT_REASON = "the agent stopped without opening a draft PR";
const UNPUSHED_REASON = "the agent stopped without pushing its changes";
const EDIT_UNPUSHED_REASON = "the agent stopped with uncommitted or unpushed edits";

const FAILED_STATUSES = ["error", "failed"];

const EXITED_REASON = "the agent exited";

export function interactiveReadyReason(runner: string): string {
  return `interactive session ready in ${runner}`;
}

export async function finishRun(
  ctx: MillContext,
  job: Job,
  run: Run | undefined,
  thread: ThreadState | "gone",
): Promise<void> {
  if (thread !== "gone" && (thread.error || FAILED_STATUSES.includes(thread.status))) {
    fail(ctx, job.key, run, thread.error ?? `the ${runnerLabel(ctx, job)} thread ${thread.status}`);

    return;
  }

  const stopShort = (reason: string) => {
    if (thread === "gone") {
      fail(ctx, job.key, run, EXITED_REASON);
    } else {
      waitForInput(ctx, job, run, reason);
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
      stopShort(EDIT_UNPUSHED_REASON);
    }

    return;
  }

  if (!run) {
    return;
  }

  if (run.kind === "feature") {
    if ((await adoptThreadPr(ctx, job, thread)) || !onSameSession(ctx, job)) {
      return;
    }

    if (job.interactive && thread !== "gone") {
      pauseForInput(ctx, job, run, interactiveReadyReason(runnerLabel(ctx, job)));
    } else {
      stopShort(NO_DRAFT_REASON);
    }

    return;
  }

  const outcome: FollowupOutcome = await readOutcome(ctx, job, run, (branch) =>
    followupOutcome(branch, run.gate === "closed"),
  );

  const finished =
    outcome === "done" || (outcome === "needs_input" && (await nothingToFix(ctx, job, run)));

  if (!onSameSession(ctx, job)) {
    return;
  }

  if (finished) {
    endRun(ctx, run, { status: "done" });
    await completeFollowup(ctx, job.key, run);
  } else if (outcome === "awaiting_push") {
    awaitPush(ctx, job.key);
  } else {
    stopShort(UNPUSHED_REASON);
  }
}

export async function adoptThreadPr(
  ctx: MillContext,
  job: Job,
  thread: ThreadState | "gone",
): Promise<boolean> {
  const linked = thread === "gone" ? null : thread.linkedPullRequestUrl;
  const pr: DiscoveredPr | undefined = linked
    ? { url: linked, state: "OPEN" }
    : await findPr(ctx, job);

  return pr !== undefined && onSameSession(ctx, job) && (await adoptPr(ctx, job, pr));
}

// add --force can drop the session and re-queue the job while a check awaits git or GitHub.
function onSameSession(ctx: MillContext, job: Job): boolean {
  return getJob(ctx.db, job.key)?.threadId === job.threadId;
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

export function waitForInput(
  ctx: MillContext,
  job: Job,
  run: Run | undefined,
  reason: string,
): void {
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
