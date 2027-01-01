import {
  RUNNER_LABELS,
  SESSION_STATES,
  WATCHED_STATES,
  decideConflict,
  type ConflictDecision,
  type JobState,
  type PrEvent,
  type PrObservation,
  type StateJob,
  type StateRestack,
} from "@openmill/core";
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

export async function applyPrEvents(
  ctx: MillDeps,
  target: number | StateJob,
  events: PrEvent[],
  observation: PrObservation,
  hadOpenRun?: boolean,
): Promise<void> {
  const before = typeof target === "number" ? ctx.state.getJob(target) : target;

  if (!before) {
    return;
  }

  ctx.log(`${before.id} PR events: ${events.join(", ")}`);

  if (!WATCHED_STATES.includes(before.state)) {
    return;
  }

  const next = PR_STATE_EVENTS.find(([event]) => events.includes(event))?.[1];
  const current = ctx.state.getJob(before.key);

  if (next) {
    let transitioned = current?.state === next;

    if (!transitioned) {
      transitioned =
        (await transition(ctx, before.key, {
          to: next,
          fields: {
            blockedReason: null,
            nextRun: null,
            ...(next === "merged" && before.prBaseBranch && observation.headSha
              ? { parentMerged: { base: before.prBaseBranch, cut: observation.headSha } }
              : {}),
          },
        })) !== undefined;
    }

    if (transitioned && next !== "done") {
      void prEnded(ctx, before, next, observation.headSha, hadOpenRun).catch((error: unknown) =>
        ctx.log(`finishing ended PR for ${before.id} failed: ${String(error)}`),
      );
    }
  }

  if (!next && events.includes("head_moved") && before.state === "awaiting_push") {
    void fetchPushed(ctx, before);
  }
}

// Only the session watcher completes awaiting_push jobs, one check at a time, so a push can't
// complete the same run twice. A push from another clone needs this fetch before it can see it.
async function fetchPushed(ctx: MillDeps, job: StateJob): Promise<void> {
  try {
    await withRepoLock(job.repoPath, () => git(job.repoPath, ["fetch", "origin", job.branchName]));
    ctx.onSchedule();
  } catch (error) {
    ctx.log(`fetching ${job.branchName} failed: ${String(error)}`);
  }
}

export async function applyMergeable(
  ctx: MillDeps,
  key: number,
  mergeable: boolean | null,
): Promise<void> {
  const job = ctx.state.getJob(key);

  if (job && conflictDecision(ctx, job, mergeable) === "clear") {
    await transition(ctx, key, {
      from: ["needs_input"],
      to: "done",
      fields: { blockedReason: null },
    });
  }
}

export function conflictDecision(
  ctx: MillDeps,
  job: StateJob,
  mergeable: boolean | null,
): ConflictDecision {
  // The agent's question can read just like openmill's own conflict reason.
  if (!job.prBaseBranch || job.pendingInputReason !== null) {
    return "none";
  }

  return decideConflict({
    state: job.state,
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

function parentRestacking(ctx: MillDeps, job: StateJob): boolean {
  const parent = ctx.state
    .jobs()
    .find(
      (other) =>
        other.repoId === job.repoId &&
        other.key !== job.key &&
        other.branchName === job.prBaseBranch,
    );

  return (
    parent !== undefined &&
    (parent.restack !== null ||
      (ctx.state.latestRun(parent.key)?.kind === "restack" &&
        RESTACK_RUN_STATES.includes(parent.state)))
  );
}

export async function adoptPr(ctx: MillDeps, job: StateJob, pr: DiscoveredPr): Promise<boolean> {
  if (pr.state === "OPEN") {
    const run = ctx.state.latestRun(job.key);

    if (run && !run.endedAt) {
      await endRun(ctx, run, { status: "done" });
    }

    if (pr.baseRefName && pr.baseRefName !== job.prBaseBranch) {
      await ctx.state.patchJob(job.key, {
        baseBranch: `origin/${pr.baseRefName}`,
        prBaseBranch: pr.baseRefName,
      });
    }

    const current = ctx.state.getJob(job.key);

    // The PR is tracked from here on, but it doesn't answer the agent's question.
    if (current?.state === "needs_input" && current.pendingInputReason !== null) {
      await ctx.state.patchJob(job.key, { prUrl: pr.url });
    } else if (!(await finish(ctx, job.key, pr.url))) {
      return false;
    }

    await savePrTitle(ctx, job, pr.title);

    return true;
  }

  const state = pr.state === "MERGED" ? "merged" : "closed";

  if (
    !(await transition(ctx, job.key, {
      to: state,
      fields: {
        prUrl: pr.url,
        blockedReason: null,
        nextRun: null,
        ...(state === "merged" && job.prBaseBranch && pr.headSha
          ? { parentMerged: { base: job.prBaseBranch, cut: pr.headSha } }
          : {}),
      },
    }))
  ) {
    return false;
  }

  await savePrTitle(ctx, job, pr.title);
  await prEnded(ctx, job, state, pr.headSha);

  return true;
}

async function prEnded(
  ctx: MillDeps,
  job: StateJob,
  state: JobState,
  headSha: string | undefined,
  hadOpenRun?: boolean,
): Promise<void> {
  const run = ctx.state.latestRun(job.key);
  const runOpen = run !== undefined && !run.endedAt;
  const live = SESSION_STATES.includes(job.state) && (hadOpenRun ?? runOpen);

  if (run && runOpen && SESSION_STATES.includes(job.state)) {
    await endRun(ctx, run, { status: "done" });
  }

  if (state === "merged") {
    await cleanUpMerged(ctx, job, live, headSha);
  }

  if (live) {
    ctx.onSchedule();
  }
}

export async function markDependents(
  ctx: MillDeps,
  parent: StateJob,
  restack: StateRestack,
): Promise<void> {
  await ctx.state.patchJob(parent.key, {
    parentMoved: {
      base: restack.base,
      cut: restack.cut,
      ...(restack.targetSha !== undefined ? { targetSha: restack.targetSha } : {}),
    },
  });
}

export async function cleanUpMerged(
  ctx: MillDeps,
  job: StateJob,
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
