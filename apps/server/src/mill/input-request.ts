import {
  editTurnOutcome,
  recordReplies,
  triggerCleared,
  type InputRequest,
  type InputRequestResult,
  type JobState,
  type PrObservation,
} from "@openmill/core";
import {
  getJob,
  latestRun,
  listJobs,
  updateJob,
  updateRun,
  type Job,
  type Run,
} from "@openmill/db";
import { ApiError, repoRoot } from "../http/validate.ts";
import { justWentIdle, runnerLabel, type ThreadState } from "../runner/types.ts";
import { gitDirs, samePath } from "../sys/git.ts";
import type { MillDeps } from "./context.ts";
import {
  adoptBranchPr,
  finishRun,
  readBranch,
  resumeRun,
  wasDiscarded,
  type RefreshPr,
} from "./finish-run.ts";
import { completeFollowup } from "./followups.ts";
import { endRun, send, sessionRisk, threadBusy, transition } from "./lifecycle.ts";
import { busy, hasNewerTurn, syncRun } from "./turns.ts";

// The states a job can be in while its agent is working. A done job is in one when the user has just
// started a turn by hand.
const ACTIVE_STATES: readonly JobState[] = ["running", "needs_input", "awaiting_push", "done"];

export async function requestInput(
  ctx: MillDeps,
  { path, reason }: InputRequest,
): Promise<InputRequestResult> {
  const { key } = await activeJobAt(ctx, path);

  // A runner that is still handing over the session would take a job that left running as cancelled.
  await ctx.launches.waitFor(key);

  const job = getJob(ctx.db, key);

  if (!job || !ACTIVE_STATES.includes(job.state as JobState)) {
    throw new ApiError(409, `the job in ${path} is ${job?.state ?? "gone"}, not active`);
  }

  const repeated = job.inputRequest?.reason === reason;
  const inputRequest = { reason, requestedAt: Date.now(), settled: false };

  if (job.state === "needs_input") {
    updateJob(ctx.db, key, { inputRequest });
  } else {
    transition(ctx, key, { to: "needs_input", fields: { inputRequest } });
  }

  if (!repeated) {
    send(ctx, "needs_input", key, reason);
  }

  ctx.onSchedule();

  if (!job.prUrl) {
    await adoptBranchPr(ctx, job);
  }

  const current = getJob(ctx.db, key) ?? job;

  return { id: job.id, state: current.state as JobState, reason, prUrl: current.prUrl };
}

async function activeJobAt(ctx: MillDeps, path: string): Promise<Job> {
  const root = await repoRoot(path);
  const matches = listJobs(ctx.db).filter((job) => samePath(job.worktreePath, root));
  const active = matches.filter((job) => ACTIVE_STATES.includes(job.state as JobState));
  const [job] = active;

  if (matches.length === 0) {
    throw new ApiError(404, `${root} is not the worktree of an openmill job`);
  }

  if (!job) {
    const states = matches.map(({ id, state }) => `${id} is ${state}`).join(", ");

    throw new ApiError(409, `no job in ${root} is active: ${states}`);
  }

  if (active.length > 1) {
    const ids = active.map(({ id }) => id).join(", ");

    throw new ApiError(409, `several active jobs share ${root}: ${ids}`);
  }

  // Another clone can be at the path of a worktree that was removed.
  const [worktree, repo] = await Promise.all([gitDirs(root), gitDirs(job.repoPath)]);

  if (!samePath(worktree.gitCommonDir, repo.gitCommonDir)) {
    throw new ApiError(409, `${root} is no longer a worktree of ${job.repoPath}`);
  }

  return job;
}

// Marks the turn that asked as over, because its session is gone or, with a thread, because it ended.
export function settleInputRequest(ctx: MillDeps, key: number, thread?: ThreadState): void {
  const request = getJob(ctx.db, key)?.inputRequest;
  const run = latestRun(ctx.db, key);

  if (!request || request.settled) {
    return;
  }

  updateJob(ctx.db, key, { inputRequest: { ...request, settled: true } });

  // A turn that ends after this is the user's reply.
  if (run && thread) {
    syncRun(ctx.db, run, thread);
  } else if (run) {
    updateRun(ctx.db, run.id, { statusAt: new Date() });
  }
}

// An agent that was only reopened reports idle, or an error if it couldn't start.
const UNSTARTED_STATUSES = ["idle", "error"];

// Agents update their status time throughout a turn, so a newer status alone doesn't mean the user
// replied. Only a turn after the one that asked does.
export async function applyInputRequest(
  ctx: MillDeps,
  job: Job,
  run: Run | undefined,
  thread: ThreadState,
  refreshPr: RefreshPr,
): Promise<void> {
  if (ctx.launches.isLaunching(job.key)) {
    return;
  }

  if (job.inputRequest?.settled) {
    const working = busy(thread) && thread.pendingRequestCount === 0 && !thread.signingIn;
    const finished =
      !threadBusy(thread) &&
      !UNSTARTED_STATUSES.includes(thread.status) &&
      run !== undefined &&
      hasNewerTurn(run, thread);

    if (working || finished) {
      await resume(ctx, job, run, thread, refreshPr);

      return;
    }
  }

  if (threadBusy(thread)) {
    return;
  }

  if (thread.statusUpdatedAt !== null && !justWentIdle(thread, Date.now())) {
    settleInputRequest(ctx, job.key, thread);
  }

  if (!job.prUrl) {
    await adoptBranchPr(ctx, job);
  }
}

async function resume(
  ctx: MillDeps,
  job: Job,
  run: Run | undefined,
  thread: ThreadState,
  refreshPr: RefreshPr,
): Promise<void> {
  // An adopted branch without a PR has no run to finish, so it goes back to waiting for its PR.
  if (!run && !job.prUrl) {
    updateJob(ctx.db, job.key, { inputRequest: null });
    ctx.onChange();

    return;
  }

  const updated = run && resumeRun(ctx, job, run, thread);
  const resumed = transition(ctx, job.key, {
    from: ["needs_input"],
    to: "running",
    fields: { blockedReason: null },
    resolvesRequest: true,
  });

  if (resumed && !busy(thread)) {
    await finishRun(ctx, { ...job, state: "running" }, updated, thread, refreshPr);
  }
}

// Completes a job whose agent asked for a decision, as if its turn had ended normally. It only ever
// reads the branch, and refuses while anything about the job is unfinished.
export async function acknowledgeRequest(
  ctx: MillDeps,
  { id, key }: Job,
  refreshPr: RefreshPr,
): Promise<JobState> {
  const refuse = (why: string) => new ApiError(409, `${id} can't be acknowledged because ${why}`);

  await ctx.launches.waitFor(key);

  const requested = getJob(ctx.db, key);
  const request = requested?.inputRequest;

  if (!requested || !request) {
    throw refuse(`it is ${requested?.state ?? "gone"} and its agent didn't ask for a decision`);
  }

  if (!requested.prUrl) {
    await adoptBranchPr(ctx, requested);
  }

  const job = getJob(ctx.db, key) ?? requested;

  if (!job.prUrl) {
    throw refuse(`it has no open PR; reply in its ${runnerLabel(ctx.runners, job)} thread instead`);
  }

  const observation = await refreshPr(job).catch((error: unknown) => {
    throw refuse(`checking its PR failed: ${String(error)}`);
  });

  if (observation?.state !== "OPEN") {
    throw refuse("its PR couldn't be confirmed as open");
  }

  const run = latestRun(ctx.db, key);
  const problem =
    (await unfinishedWork(ctx, job, run, observation)) ?? (await sessionRisk(ctx, job));

  if (problem) {
    throw refuse(problem);
  }

  const current = getJob(ctx.db, key);

  if (
    current?.inputRequest?.requestedAt !== request.requestedAt ||
    current.threadId !== job.threadId ||
    latestRun(ctx.db, key)?.id !== run?.id
  ) {
    throw refuse("it changed in the meantime; try again");
  }

  await complete(ctx, key, run, observation);
  ctx.onSchedule();

  return getJob(ctx.db, key)?.state as JobState;
}

function isOpenFollowup(run: Run | undefined): run is Run {
  return run !== undefined && run.endedAt === null && run.kind !== "feature";
}

async function unfinishedWork(
  ctx: MillDeps,
  job: Job,
  run: Run | undefined,
  observation: PrObservation,
): Promise<string | undefined> {
  const branch = await readBranch(ctx, job, run);

  if (!branch) {
    return `the branch in ${job.worktreePath} couldn't be read`;
  }

  if (editTurnOutcome(branch) !== "done") {
    return `${job.worktreePath} has uncommitted or unpushed changes`;
  }

  if (!isOpenFollowup(run) || (run.trigger && triggerCleared(run.trigger, observation))) {
    return undefined;
  }

  return !branch.progressed || (await wasDiscarded(job, run))
    ? `its ${run.kind} run hasn't pushed a fix; reply in its ${runnerLabel(ctx.runners, job)} thread instead`
    : undefined;
}

async function complete(
  ctx: MillDeps,
  key: number,
  run: Run | undefined,
  observation: PrObservation,
): Promise<void> {
  const to = isOpenFollowup(run) ? "running" : "done";

  transition(ctx, key, { to, fields: { blockedReason: null }, resolvesRequest: true });

  if (run && !run.endedAt) {
    if (run.trigger) {
      updateRun(ctx.db, run.id, { trigger: recordReplies(run.trigger, observation) });
    }

    endRun(ctx, run, { status: "done" });
  }

  // Landing a restack can take a while. If openmill stops partway, the watcher finishes the job.
  if (isOpenFollowup(run)) {
    await completeFollowup(ctx, key, run);
  }
}
