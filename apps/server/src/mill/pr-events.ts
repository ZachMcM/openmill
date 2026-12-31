import {
  RUNNER_LABELS,
  SESSION_STATES,
  WATCHED_STATES,
  conflictReason,
  decideConflict,
  stackedOn,
  type ConflictDecision,
  type JobState,
  type PrEvent,
  type PrObservation,
} from "@openmill/core";
import { getJob, latestRun, listJobs, updateJob, type Job, type RestackRecord } from "@openmill/db";
import type { DiscoveredPr } from "../github/discover.ts";
import { git, withRepoLock } from "../sys/git.ts";
import type { MillDeps } from "./context.ts";
import { endRun, finish, removeWorktreeIfSafe, sessionGone, transition } from "./lifecycle.ts";
import { savePrTitle } from "./pr-title.ts";

const PR_STATE_EVENTS: ReadonlyArray<[PrEvent, JobState]> = [
  ["merged", "merged"],
  ["closed", "closed"],
  ["reopened", "done"],
];

export function applyPrEvents(
  ctx: MillDeps,
  key: number,
  events: PrEvent[],
  observation: PrObservation,
): void {
  const job = getJob(ctx.db, key);

  if (!job) {
    return;
  }

  ctx.log(`${job.id} PR events: ${events.join(", ")}`);

  if (!WATCHED_STATES.includes(job.state as JobState)) {
    return;
  }

  const next = PR_STATE_EVENTS.find(([event]) => events.includes(event))?.[1];

  const fields = { blockedReason: null, nextRun: null };

  if (next && transition(ctx, key, { to: next, fields }) && next !== "done") {
    void prEnded(ctx, job, next, observation.headSha);
  }

  if (!next && events.includes("head_moved") && job.state === "awaiting_push") {
    void fetchPushed(ctx, job);
  }
}

// Only the session watcher completes awaiting_push jobs, one check at a time, so a push can't
// complete the same run twice. A push from another clone needs this fetch before it can see it.
async function fetchPushed(ctx: MillDeps, job: Job): Promise<void> {
  try {
    await withRepoLock(job.repoPath, () => git(job.repoPath, ["fetch", "origin", job.branchName]));
    ctx.onSchedule();
  } catch (error) {
    ctx.log(`fetching ${job.branchName} failed: ${String(error)}`);
  }
}

export function applyMergeable(ctx: MillDeps, key: number, mergeable: boolean | null): void {
  const job = getJob(ctx.db, key);

  if (job && conflictDecision(ctx, job, mergeable) === "clear") {
    transition(ctx, key, { from: ["needs_input"], to: "done", fields: { blockedReason: null } });
  }
}

export function conflictDecision(
  ctx: MillDeps,
  job: Job,
  mergeable: boolean | null,
): ConflictDecision {
  // The agent's question can read just like openmill's own conflict reason.
  if (!job.prBaseBranch || job.pendingInputReason !== null) {
    return "none";
  }

  return decideConflict({
    state: job.state as JobState,
    restacking: job.restack !== null,
    parentRestacking: parentRestacking(ctx, job),
    blockedReason: job.blockedReason,
    base: job.prBaseBranch,
    mergeable,
  });
}

const RESTACK_RUN_STATES: readonly JobState[] = [
  "queued",
  "running",
  "needs_input",
  "awaiting_push",
];

function parentRestacking(ctx: MillDeps, job: Job): boolean {
  const parent = listJobs(ctx.db).find(
    (other) =>
      other.repoPath === job.repoPath &&
      other.key !== job.key &&
      other.branchName === job.prBaseBranch,
  );

  return (
    parent !== undefined &&
    (parent.restack !== null ||
      (latestRun(ctx.db, parent.key)?.kind === "restack" &&
        RESTACK_RUN_STATES.includes(parent.state as JobState)))
  );
}

export async function adoptPr(ctx: MillDeps, job: Job, pr: DiscoveredPr): Promise<boolean> {
  if (pr.state === "OPEN") {
    const run = latestRun(ctx.db, job.key);

    if (run && !run.endedAt) {
      endRun(ctx, run, { status: "done" });
    }

    if (pr.baseRefName && pr.baseRefName !== job.prBaseBranch) {
      updateJob(ctx.db, job.key, {
        baseBranch: `origin/${pr.baseRefName}`,
        prBaseBranch: pr.baseRefName,
      });
    }

    const current = getJob(ctx.db, job.key);

    // The PR is tracked from here on, but it doesn't answer the agent's question.
    if (current?.state === "needs_input" && current.pendingInputReason !== null) {
      updateJob(ctx.db, job.key, { prUrl: pr.url });
      ctx.onChange();
    } else if (!finish(ctx, job.key, pr.url)) {
      return false;
    }

    savePrTitle(ctx, job, pr.title);

    return true;
  }

  const state = pr.state === "MERGED" ? "merged" : "closed";

  if (
    !transition(ctx, job.key, {
      to: state,
      fields: { prUrl: pr.url, blockedReason: null, nextRun: null },
    })
  ) {
    return false;
  }

  savePrTitle(ctx, job, pr.title);
  await prEnded(ctx, job, state, pr.headSha);

  return true;
}

async function prEnded(
  ctx: MillDeps,
  job: Job,
  state: JobState,
  headSha: string | undefined,
): Promise<void> {
  const run = latestRun(ctx.db, job.key);
  const live = SESSION_STATES.includes(job.state as JobState) && run !== undefined && !run.endedAt;

  if (run && live) {
    endRun(ctx, run, { status: "done" });
  }

  if (state === "merged") {
    if (job.prBaseBranch && headSha) {
      markDependents(ctx, job, { base: job.prBaseBranch, cut: headSha });
    }

    await cleanUpMerged(ctx, job, live, headSha);
  }

  if (live) {
    ctx.onSchedule();
  }
}

export function markDependents(ctx: MillDeps, parent: Job, restack: RestackRecord): void {
  for (const job of listJobs(ctx.db)) {
    if (!stackedOn(job, parent)) {
      continue;
    }

    // A child that hasn't restacked yet still forks from its first cut, not from the parent's
    // intermediate heads.
    updateJob(ctx.db, job.key, {
      restack: { ...restack, cut: job.restack?.cut ?? restack.cut },
    });

    // The fast lane can report the conflict a parent merge causes before the watcher sees the merge.
    if (
      job.pendingInputReason === null &&
      job.blockedReason === conflictReason(parent.branchName)
    ) {
      transition(ctx, job.key, {
        from: ["needs_input"],
        to: "done",
        fields: { blockedReason: null },
      });
    }
  }
}

async function cleanUpMerged(
  ctx: MillDeps,
  job: Job,
  live: boolean,
  headSha: string | undefined,
): Promise<void> {
  const keep = (why: string) =>
    ctx.log(`kept the worktree and branch of merged job ${job.id} because ${why}`);

  if (live && !(await sessionGone(ctx, job))) {
    keep(`its ${RUNNER_LABELS[job.runner]} thread was still running a turn`);

    return;
  }

  try {
    const risk = await removeWorktreeIfSafe(ctx, job, headSha);

    if (risk) {
      keep(risk);
    }
  } catch (error) {
    ctx.log(`cleaning up merged job ${job.id} failed: ${String(error)}`);
  }
}
