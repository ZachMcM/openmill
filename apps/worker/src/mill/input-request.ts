import type { NeedsInputRequest, NeedsInputResult, StateJob, StateRun } from "@openmill/core";
import { ApiError, repoRoot } from "../http/errors.ts";
import { isTracked } from "../runner/session-watcher.ts";
import { justWentIdle, liveSession } from "../runner/types.ts";
import { checkedOutBranch, gitDirs, samePath } from "../sys/git.ts";
import type { MillDeps } from "./context.ts";
import { hasOpenWork, sessionBusy } from "./lifecycle.ts";
import { hasNewerTurn } from "./turns.ts";

// Only records the question. The job moves to needs_input when the agent's turn ends.
export async function requestInput(
  ctx: MillDeps,
  { cwd, reason }: NeedsInputRequest,
): Promise<NeedsInputResult> {
  const job = await jobAt(ctx, await repoRoot(cwd));

  // Without a turn to end, the question would hold up the job's follow-ups and never be asked.
  if (!(await sessionBusy(ctx, job))) {
    throw new ApiError(409, `the agent of ${job.id} isn't running a turn`);
  }

  const current = ctx.state.getJob(job.key);

  if (!current || current.threadId !== job.threadId || !canAsk(ctx, current)) {
    throw new ApiError(409, `${job.id} changed while its question was being saved; try again`);
  }

  await ctx.state.patchJob(job.key, {
    pendingInputReason: reason,
    ...(current.state === "needs_input" ? { blockedReason: null } : {}),
  });

  return { id: job.id };
}

// An older version of openmill can finish a turn without asking its question, which would then hold
// up the job for good. The session is read again, because a new turn may have just asked it.
export async function dropStaleQuestion(
  ctx: MillDeps,
  job: StateJob,
  run: StateRun | undefined,
): Promise<boolean> {
  if (!run || job.threadId === null) {
    return false;
  }

  const session = liveSession(
    await ctx.runners[job.runner]?.show(job.threadId).catch(() => undefined),
  );
  const current = ctx.state.getJob(job.key);

  if (
    !session ||
    (!session.statusUpdatedAt && session.turnId == null) ||
    hasOpenWork(session) ||
    justWentIdle(session, Date.now()) ||
    hasNewerTurn(run, session) ||
    current?.state !== job.state ||
    current.threadId !== job.threadId ||
    current.pendingInputReason !== job.pendingInputReason
  ) {
    return false;
  }

  await ctx.state.patchJob(job.key, { pendingInputReason: null });

  return true;
}

function canAsk(ctx: MillDeps, job: StateJob): boolean {
  return ctx.runners[job.runner] !== undefined && (job.state === "running" || isTracked(job));
}

async function jobAt(ctx: MillDeps, worktree: string): Promise<StateJob> {
  const found: StateJob[] = [];

  for (const job of ctx.state.ownedJobs()) {
    if (samePath(job.worktreePath, worktree) && (await isOnJobBranch(job, worktree))) {
      found.push(job);
    }
  }

  const [job, ...others] = found.filter((candidate) => canAsk(ctx, candidate));

  if (job && others.length === 0) {
    return job;
  }

  if (job) {
    const ids = [job, ...others].map(({ id }) => id).join(", ");

    throw new ApiError(409, `${worktree} belongs to several active jobs (${ids})`);
  }

  if (found.length > 0) {
    const states = found.map(({ id, state }) => `${id} is ${state}`).join(", ");

    throw new ApiError(409, `${worktree} has no active job (${states})`);
  }

  throw new ApiError(404, `${worktree} isn't on the branch of an openmill job`);
}

// Another clone or branch can replace a worktree that was removed.
async function isOnJobBranch(job: StateJob, worktree: string): Promise<boolean> {
  try {
    const [repo, current, branch] = await Promise.all([
      gitDirs(job.repoPath),
      gitDirs(worktree),
      checkedOutBranch(worktree),
    ]);

    return branch === job.branchName && samePath(repo.gitCommonDir, current.gitCommonDir);
  } catch {
    return false;
  }
}
