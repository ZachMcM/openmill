import { existsSync } from "node:fs";
import {
  conflictAttempts,
  conflictReason,
  decideFollowup,
  prNotificationFor,
  pushModeFor,
  resolveRepoConfig,
  type Config,
  type FollowupDecision,
  type JobState,
  type PrObservation,
  type PrState,
} from "@openmill/core";
import {
  getJob,
  getObservation,
  listJobs,
  listRuns,
  updateJob,
  updateObservation,
  type Job,
  type NextRunRecord,
  type RestackRecord,
  type Run,
} from "@openmill/db";
import type { ConfigReader } from "../sys/config-store.ts";
import { errorDetail } from "../sys/exec.ts";
import {
  fastForward,
  fetchBranch,
  fetchOriginHead,
  git,
  isAncestor,
  withRepoLock,
} from "../sys/git.ts";
import type { MillDeps } from "./context.ts";
import {
  SESSION_OPEN_REASON,
  canStartWork,
  finish,
  needsInput,
  send,
  sessionBusy,
  transition,
} from "./lifecycle.ts";
import { conflictDecision, markDependents } from "./pr-events.ts";

export interface FollowupRunner {
  run(): void;
  forget(jobKey: number): void;
  close(): Promise<void>;
}

export function createFollowupRunner(ctx: MillDeps, config: ConfigReader): FollowupRunner {
  const preparing = new Set<number>();
  const followups = new Set<Promise<void>>();
  const staleHeads = new Map<number, string>();

  function inBackground(job: Job, task: () => Promise<void>): void {
    preparing.add(job.key);

    const pending = task()
      .catch((error: unknown) => {
        ctx.log(`follow-up for ${job.id} failed: ${String(error)}`);
        needsInput(ctx, job.key, errorDetail(error));
      })
      .finally(() => {
        preparing.delete(job.key);
        followups.delete(pending);
        ctx.onSchedule();
      });

    followups.add(pending);
  }

  return {
    run() {
      const snapshot = config.get();

      for (const job of listJobs(ctx.db)) {
        if (!canStartWork(job)) {
          continue;
        }

        notifyReady(ctx, job);

        // A job whose runner is gone is history, so its branch and worktree stay as they are.
        if (preparing.has(job.key) || !ctx.runners[job.runner]) {
          continue;
        }

        const { restack } = job;

        if (restack) {
          inBackground(job, () => restackJob(ctx, job.key, restack, snapshot));
        } else if (conflictDecision(ctx, job, storedMergeable(ctx, job)) === "reconcile") {
          inBackground(job, () => reconcile(ctx, job.key, snapshot));
        } else if (decide(ctx, job, snapshot, staleHeads).action !== "none") {
          inBackground(job, () => prepareFollowup(ctx, job.key, snapshot, staleHeads));
        }
      }
    },
    forget(jobKey) {
      staleHeads.delete(jobKey);
    },
    async close() {
      await Promise.allSettled(followups);
    },
  };
}

export async function completeFollowup(ctx: MillDeps, key: number, run: Run): Promise<void> {
  const job = getJob(ctx.db, key);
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
      updateObservation(ctx.db, key, { mergeable: null });
    }
  }

  finish(ctx, key, getJob(ctx.db, key)?.prUrl as string);
}

function storedMergeable(ctx: MillDeps, job: Job): boolean | null {
  const row = getObservation(ctx.db, job.key);

  return row?.prUrl === job.prUrl ? row.mergeable : null;
}

function observationOf(ctx: MillDeps, job: Job): PrObservation | undefined {
  const row = getObservation(ctx.db, job.key);

  return row && row.prUrl === job.prUrl ? { ...row, state: row.state as PrState } : undefined;
}

function notifyReady(ctx: MillDeps, job: Job): void {
  const observation = observationOf(ctx, job);

  if (
    observation &&
    getObservation(ctx.db, job.key)?.readyNotifiedSha !== observation.headSha &&
    prNotificationFor(job.state as JobState, observation) === "ready_for_review"
  ) {
    updateObservation(ctx.db, job.key, { readyNotifiedSha: observation.headSha });
    send(ctx, "ready_for_review", job.key, "every check passed");
  }
}

function decide(
  ctx: MillDeps,
  job: Job,
  config: Config,
  staleHeads: ReadonlyMap<number, string>,
): FollowupDecision {
  return decideFollowup({
    state: job.state as JobState,
    observation: observationOf(ctx, job),
    runs: listRuns(ctx.db, job.key),
    attempts: resolveRepoConfig(config, job.repoPath).followup_attempts,
    staleHead: staleHeads.get(job.key),
  });
}

function stillFree(ctx: MillDeps, key: number): boolean {
  return canStartWork(getJob(ctx.db, key));
}

async function prepareFollowup(
  ctx: MillDeps,
  key: number,
  config: Config,
  staleHeads: Map<number, string>,
): Promise<void> {
  const job = getJob(ctx.db, key);

  if (!job) {
    return;
  }

  const deferWorktree = job.threadId === null && !existsSync(job.worktreePath);
  const remoteHead = await withRepoLock(job.repoPath, () =>
    deferWorktree ? fetchOriginHead(job.repoPath, job.branchName) : fetchBranch(job),
  );
  const observed = getObservation(ctx.db, key)?.headSha;

  if (observed && observed !== remoteHead) {
    staleHeads.set(key, observed);
  }

  const current = getJob(ctx.db, key);
  const decision = current ? decide(ctx, current, config, staleHeads) : { action: "none" as const };

  if (decision.action === "none") {
    return;
  }

  if (decision.action === "exhausted") {
    needsInput(ctx, key, decision.reason, true);

    return;
  }

  if (await sessionBusy(ctx, job)) {
    needsInput(ctx, key, SESSION_OPEN_REASON);

    return;
  }

  let startSha = remoteHead;

  if (!deferWorktree) {
    const synced = await fastForward(job.worktreePath, job.branchName);

    if ("problem" in synced) {
      needsInput(ctx, key, synced.problem);

      return;
    }

    startSha = synced.head;
  }

  queueRun(ctx, key, {
    kind: "followup",
    trigger: decision.trigger,
    gate:
      pushModeFor(decision.trigger, resolveRepoConfig(config, job.repoPath)) === "wait"
        ? "closed"
        : null,
    startSha,
    resume: false,
  });
}

async function reconcile(ctx: MillDeps, key: number, config: Config): Promise<void> {
  const job = getJob(ctx.db, key);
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
    updateObservation(ctx.db, key, { mergeable: null });

    return;
  }

  if (
    conflictAttempts(listRuns(ctx.db, key), base, record.baseSha) >=
    resolveRepoConfig(config, job.repoPath).followup_attempts
  ) {
    needsInput(ctx, key, conflictReason(base), true);

    return;
  }

  await restackJob(ctx, key, record, config);
}

async function restackJob(
  ctx: MillDeps,
  key: number,
  record: RestackRecord,
  config: Config,
): Promise<void> {
  const { base } = record;
  const job = getJob(ctx.db, key);

  if (!job) {
    return;
  }

  const cwd = job.worktreePath;

  if (await sessionBusy(ctx, job)) {
    needsInput(ctx, key, SESSION_OPEN_REASON);

    return;
  }

  const landed = await withRepoLock(job.repoPath, async () => {
    await fetchBranch(job);

    const synced = await fastForward(cwd, job.branchName);

    if ("problem" in synced) {
      needsInput(ctx, key, synced.problem);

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

    if (!stillFree(ctx, key)) {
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
    if (!stillFree(ctx, key)) {
      return;
    }

    updateObservation(ctx.db, key, { mergeable: null });
    await landRestack(ctx, key, record, landed);

    return;
  }

  if (await sessionBusy(ctx, job)) {
    needsInput(ctx, key, SESSION_OPEN_REASON);

    return;
  }

  queueRun(ctx, key, {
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
  job: Job,
  restack: RestackRecord,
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

interface LandedRestack {
  before: string;
  after: string;
  rebasedOnto: string;
}

async function landRestack(
  ctx: MillDeps,
  key: number,
  record: RestackRecord,
  { before, after, rebasedOnto }: LandedRestack,
): Promise<void> {
  const job = getJob(ctx.db, key);

  if (!job) {
    return;
  }

  // Goes first because a retry after a failed retarget finds nothing to rebase, so it can't tell
  // that the branch moved.
  if (after !== before) {
    markDependents(ctx, job, { base: job.branchName, cut: before, targetSha: after });
  }

  // A different base means the parent merged mid-restack. GitHub already retargeted the PR then,
  // and the old base branch may be gone, so the next restack retargets instead.
  if (job.restack?.base === record.base && job.prUrl && job.prBaseBranch !== record.base) {
    await ctx.github.editPrBase(job.repoPath, job.prUrl, record.base);
  }

  // Read again because the parent can move while the PR is being retargeted.
  const pending = getJob(ctx.db, key)?.restack;

  updateJob(ctx.db, key, {
    baseBranch: `origin/${record.base}`,
    prBaseBranch: record.base,
    restack:
      pending && !satisfies(pending, record, rebasedOnto) ? { ...pending, cut: rebasedOnto } : null,
  });
}

// The parent pushes before it marks its children, so a record that hasn't changed since the restack
// started is satisfied even if the base has moved past its target.
function satisfies(pending: RestackRecord, record: RestackRecord, rebasedOnto: string): boolean {
  return (
    pending.base === record.base &&
    (pending.targetSha === undefined ||
      pending.targetSha === rebasedOnto ||
      pending.targetSha === record.targetSha)
  );
}

function queueRun(ctx: MillDeps, key: number, nextRun: NextRunRecord): void {
  if (stillFree(ctx, key)) {
    transition(ctx, key, { from: ["done"], to: "queued", fields: { nextRun } });
  }
}
