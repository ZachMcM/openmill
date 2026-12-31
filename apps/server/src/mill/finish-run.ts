import {
  RUNNER_LABELS,
  editTurnOutcome,
  followupOutcome,
  recordReplies,
  triggerCleared,
  type BranchState,
  type FollowupOutcome,
  type PrObservation,
} from "@openmill/core";
import { getJob, updateRun, type Job, type Run } from "@openmill/db";
import type { SessionLookup } from "../runner/types.ts";
import { branchState, git, withRepoLock } from "../sys/git.ts";
import type { MillDeps } from "./context.ts";
import { completeFollowup } from "./followups.ts";
import { awaitPush, endRun, fail, findPr, inEditTurn, notify, transition } from "./lifecycle.ts";
import { adoptPr } from "./pr-events.ts";

const NO_DRAFT_REASON = "the agent stopped without opening a draft PR";
const UNPUSHED_REASON = "the agent stopped without pushing its changes";
const UNCOMMITTED_REASON = "the agent stopped with uncommitted changes";

const EXITED_REASON = "the agent exited";

export type RefreshPr = (job: Job) => Promise<PrObservation | undefined>;

export function interactiveReadyReason(runner: string): string {
  return `interactive session ready in ${runner}`;
}

export async function finishRun(
  ctx: MillDeps,
  job: Job,
  run: Run | undefined,
  session: SessionLookup,
  refreshPr: RefreshPr,
): Promise<void> {
  if (session !== "gone" && session.status === "error") {
    fail(ctx, job.key, run, session.error ?? "the agent reported an error");

    return;
  }

  if (askUser(ctx, job, run)) {
    if (job.prUrl === null) {
      await adoptBranchPr(ctx, job);
    }

    return;
  }

  const stopShort = async (reason: string) => {
    if (session !== "gone") {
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
    } else if (outcome === "awaiting_push") {
      awaitPush(ctx, job.key);
    } else {
      await stopShort(UNCOMMITTED_REASON);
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

    if (job.interactive && session !== "gone") {
      pauseForInput(ctx, job, run, interactiveReadyReason(RUNNER_LABELS[job.runner]));
    } else {
      await stopShort(NO_DRAFT_REASON);
    }

    return;
  }

  const outcome = await readOutcome(ctx, job, run, (branch) =>
    followupOutcome(branch, run.gate === "closed"),
  );

  const observation =
    outcome === "awaiting_push" ? undefined : await refreshAfterRun(ctx, job, run, refreshPr);
  const nothingToFix =
    run.trigger !== null && observation !== undefined && triggerCleared(run.trigger, observation);
  const finished = outcome === "done" || nothingToFix;

  // The refresh can find the PR merged or closed.
  if (!onSameSession(ctx, job) || getJob(ctx.db, job.key)?.state !== "running") {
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
            agent: run?.agent ?? job.agent,
            jobId: job.id,
          })
          .catch(() => undefined);

  return reason ?? EXITED_REASON;
}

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
  blockedReason: string | null = null,
): boolean {
  const openRun = run && !run.endedAt ? run : undefined;

  if (
    !transition(ctx, job.key, {
      from: ["running"],
      to: "needs_input",
      fields: { blockedReason, waitReason: openRun ? null : reason },
    })
  ) {
    return false;
  }

  if (openRun) {
    updateRun(ctx.db, openRun.id, { result: { status: "needs_input", reason } });
  }

  return true;
}

export function waitForInput(
  ctx: MillDeps,
  job: Job,
  run: Run | undefined,
  reason: string,
  blockedReason: string | null = null,
): boolean {
  const paused = pauseForInput(ctx, job, run, reason, blockedReason);

  if (paused) {
    notify(ctx, job.key, "running", "needs_input", reason);
  }

  return paused;
}

// Hands the user the question the agent recorded with needs-input, if there is one.
function askUser(ctx: MillDeps, job: Job, run: Run | undefined): boolean {
  const reason = getJob(ctx.db, job.key)?.pendingInputReason;

  return !!reason && waitForInput(ctx, job, run, reason, reason);
}

async function readOutcome(
  ctx: MillDeps,
  job: Job,
  run: Run | undefined,
  decide: (branch: BranchState) => FollowupOutcome,
): Promise<FollowupOutcome> {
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

// Runs before the job is done, so the replies the agent left can't trigger another follow-up.
export async function refreshAfterRun(
  ctx: MillDeps,
  job: Job,
  run: Run,
  refreshPr: RefreshPr,
): Promise<PrObservation | undefined> {
  if (!run.trigger) {
    return undefined;
  }

  try {
    const observation = await refreshPr(job);

    if (observation) {
      updateRun(ctx.db, run.id, { trigger: recordReplies(run.trigger, observation) });
    }

    return observation;
  } catch (error) {
    ctx.log(`refreshing the PR of ${job.id} failed: ${String(error)}`);

    return undefined;
  }
}
