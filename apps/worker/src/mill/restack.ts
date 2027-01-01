import {
  conflictAttempts,
  conflictReason,
  resolveRepoConfig,
  type Config,
  type StateJob,
  type StateNextRun,
  type StateRestack,
  type StateRun,
} from "@openmill/core";
import { fastForward, fetchBranch, git, isAncestor, withRepoLock } from "../sys/git.ts";
import type { MillDeps } from "./context.ts";
import {
  SESSION_OPEN_REASON,
  canStartWork,
  finish,
  needsInput,
  sessionBusy,
  transition,
} from "./lifecycle.ts";
import { markDependents } from "./pr-events.ts";

export async function completeFollowup(ctx: MillDeps, key: number, run: StateRun): Promise<void> {
  const job = ctx.state.getJob(key);
  const restack = run.restack ?? job?.restack;

  if (job && run.kind === "restack" && run.startSha && restack) {
    try {
      const rebasedOnto = await agentRebasedOnto(job, restack, run.startSha);

      if (rebasedOnto) {
        await landRestack(ctx, key, restack, {
          before: run.startSha,
          after: await git(job.worktreePath, ["rev-parse", "HEAD"]),
          rebasedOnto,
        });
      } else {
        ctx.log(
          `${job.id} isn't on ${restack.base} after its restack, so its PR wasn't retargeted`,
        );
      }
    } catch (error) {
      ctx.log(`retargeting ${job.id} after its restack failed: ${String(error)}`);
    }

    if (restack.baseSha) {
      await ctx.state.updateObservation(key, { mergeable: null });
    }
  }

  const prUrl = ctx.state.getJob(key)?.prUrl;

  if (prUrl) {
    await finish(ctx, key, prUrl);
  }
}

export async function reconcileConflict(ctx: MillDeps, key: number, config: Config): Promise<void> {
  const job = ctx.state.getJob(key);
  const base = job?.prBaseBranch;

  if (!job || !base) {
    return;
  }

  const record = await withRepoLock(job.repoPath, async () => {
    await fetchBranch(job);

    const cwd = job.worktreePath;

    return {
      base,
      cut: await git(cwd, ["merge-base", `origin/${job.branchName}`, `origin/${base}`]),
      baseSha: await git(cwd, ["rev-parse", `origin/${base}`]),
    };
  });

  if (record.cut === record.baseSha) {
    await ctx.state.updateObservation(key, { mergeable: null });

    return;
  }

  if (
    conflictAttempts(ctx.state.runsFor(key), base, record.baseSha) >=
    resolveRepoConfig(config, job.repoPath).followup_attempts
  ) {
    await needsInput(ctx, key, conflictReason(base), true);

    return;
  }

  await restackJob(ctx, key, record, config);
}

export async function restackJob(
  ctx: MillDeps,
  key: number,
  record: StateRestack,
  config: Config,
): Promise<void> {
  const { base } = record;
  const job = ctx.state.getJob(key);

  if (!job) {
    return;
  }

  const cwd = job.worktreePath;

  if (await sessionBusy(ctx, job)) {
    await needsInput(ctx, key, SESSION_OPEN_REASON);

    return;
  }

  const landed = await withRepoLock(job.repoPath, async () => {
    await fetchBranch(job);

    const synced = await fastForward(cwd, job.branchName);

    if ("problem" in synced) {
      await needsInput(ctx, key, synced.problem);

      return undefined;
    }

    const before = synced.head;
    const rebasedOnto = await git(cwd, ["rev-parse", `origin/${base}`]);

    // Checks the pushed branch, not HEAD, so a rebase that only exists locally still gets pushed.
    if (await isAncestor(cwd, rebasedOnto, `origin/${job.branchName}`)) {
      return { conflict: false as const, before, after: before, rebasedOnto };
    }

    const cut = await effectiveCut(cwd, record.cut, rebasedOnto);

    try {
      await git(cwd, ["rebase", "--onto", rebasedOnto, cut]);
    } catch {
      await git(cwd, ["rebase", "--abort"]).catch(() => {});

      return { conflict: true as const, before, cut, rebasedOnto };
    }

    if (!canStartWork(ctx.state.getJob(key))) {
      await git(cwd, ["reset", "--hard", before]);

      return undefined;
    }

    try {
      await git(cwd, ["push", "--force-with-lease", "origin", job.branchName]);
    } catch (error) {
      await git(cwd, ["reset", "--hard", before]);

      throw error;
    }

    const after = await git(cwd, ["rev-parse", "HEAD"]);

    return { conflict: false as const, before, after, rebasedOnto };
  });

  if (!landed) {
    return;
  }

  if (!landed.conflict) {
    if (!canStartWork(ctx.state.getJob(key))) {
      return;
    }

    await ctx.state.updateObservation(key, { mergeable: null });
    await landRestack(ctx, key, record, landed);

    return;
  }

  if (await sessionBusy(ctx, job)) {
    await needsInput(ctx, key, SESSION_OPEN_REASON);

    return;
  }

  await queueRestackRun(ctx, key, {
    kind: "restack",
    trigger: null,
    gate: resolveRepoConfig(config, job.repoPath).review_push === "wait" ? "closed" : null,
    startSha: landed.before,
    resume: false,
    restack: { ...record, cut: landed.cut, targetSha: landed.rebasedOnto },
  });
}

// A parent can move past the commit this branch forked from, so a cut outside the branch's history
// becomes the nearest commit the branch shares with either the old parent or the new base.
async function effectiveCut(cwd: string, cut: string, onto: string): Promise<string> {
  // The cut may never have been fetched, if the parent's branch was pushed, merged, and deleted.
  if (await isAncestor(cwd, cut, "HEAD").catch(() => false)) {
    return cut;
  }

  return git(cwd, ["merge-base", "HEAD", onto, cut]).catch(() =>
    git(cwd, ["merge-base", "HEAD", onto]),
  );
}

// The agent rebases onto whatever origin/<base> was at the time, and it may have moved since.
// Returns undefined when the branch was never rebased, such as after a discard.
export async function agentRebasedOnto(
  job: StateJob,
  restack: StateRestack,
  startSha: string,
): Promise<string | undefined> {
  const cwd = job.worktreePath;

  for (const ref of [`origin/${restack.base}`, job.restack?.targetSha, restack.targetSha]) {
    if (ref && (await isAncestor(cwd, ref, "HEAD").catch(() => false))) {
      return git(cwd, ["rev-parse", ref]);
    }
  }

  // A rebase replaces startSha, so a branch still in line with it was only reset. Otherwise the
  // agent used a base that has been rewritten since.
  const rebased =
    !(await isAncestor(cwd, startSha, "HEAD")) && !(await isAncestor(cwd, "HEAD", startSha));

  return rebased ? restack.cut : undefined;
}

// A clean branch with nothing left to push can also mean the user threw the run's commits away.
export async function wasDiscarded(job: StateJob, run: StateRun): Promise<boolean> {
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

interface LandedRestack {
  before: string;
  after: string;
  rebasedOnto: string;
}

async function landRestack(
  ctx: MillDeps,
  key: number,
  record: StateRestack,
  { before, after, rebasedOnto }: LandedRestack,
): Promise<void> {
  const job = ctx.state.getJob(key);

  if (!job) {
    return;
  }

  // Goes first because a retry after a failed retarget finds nothing to rebase, so it can't tell
  // that the branch moved.
  if (after !== before) {
    await markDependents(ctx, job, { base: job.branchName, cut: before, targetSha: after });
  }

  // A different base means the parent merged mid-restack. GitHub already retargeted the PR then,
  // and the old base branch may be gone, so the next restack retargets instead.
  if (job.restack?.base === record.base && job.prUrl && job.prBaseBranch !== record.base) {
    await ctx.github.editPrBase(job.repoPath, job.prUrl, record.base);
  }

  // Read again because the parent can move while the PR is being retargeted.
  const pending = ctx.state.getJob(key)?.restack;

  await ctx.state.patchJob(key, {
    baseBranch: `origin/${record.base}`,
    prBaseBranch: record.base,
    restack:
      pending && !satisfies(pending, record, rebasedOnto) ? { ...pending, cut: rebasedOnto } : null,
  });
}

// The parent pushes before it marks its children, so a record that hasn't changed since the restack
// started is satisfied even if the base has moved past its target.
function satisfies(pending: StateRestack, record: StateRestack, rebasedOnto: string): boolean {
  return (
    pending.base === record.base &&
    (pending.targetSha === undefined ||
      pending.targetSha === rebasedOnto ||
      pending.targetSha === record.targetSha)
  );
}

async function queueRestackRun(ctx: MillDeps, key: number, nextRun: StateNextRun): Promise<void> {
  if (canStartWork(ctx.state.getJob(key))) {
    await transition(ctx, key, { from: ["done"], to: "queued", fields: { nextRun } });
  }
}
