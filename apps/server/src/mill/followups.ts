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
import { fastForward, fetchBranch, fetchOriginHead, git, withRepoLock } from "../sys/git.ts";
import type { MillContext } from "./context.ts";
import {
  SESSION_OPEN_REASON,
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

export function createFollowupRunner(ctx: MillContext, config: ConfigReader): FollowupRunner {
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
        ctx.schedule();
      });

    followups.add(pending);
  }

  return {
    run() {
      const snapshot = config.get();

      for (const job of listJobs(ctx.db)) {
        if (job.state !== "done") {
          continue;
        }

        notifyReady(ctx, job);

        if (preparing.has(job.key)) {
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

export async function completeFollowup(ctx: MillContext, key: number, run: Run): Promise<void> {
  const restack = run.restack ?? getJob(ctx.db, key)?.restack;

  if (run.kind === "restack" && run.startSha && restack) {
    try {
      await landRestack(ctx, key, run.startSha, restack);
    } catch (error) {
      ctx.log(`retargeting ${getJob(ctx.db, key)?.id} after its restack failed: ${String(error)}`);
    }

    if (restack.baseSha) {
      updateObservation(ctx.db, key, { mergeable: null });
    }
  }

  finish(ctx, key, getJob(ctx.db, key)?.prUrl as string);
}

function storedMergeable(ctx: MillContext, job: Job): boolean | null {
  const row = getObservation(ctx.db, job.key);

  return row?.prUrl === job.prUrl ? row.mergeable : null;
}

function observationOf(ctx: MillContext, job: Job): PrObservation | undefined {
  const row = getObservation(ctx.db, job.key);

  return row && row.prUrl === job.prUrl ? { ...row, state: row.state as PrState } : undefined;
}

function notifyReady(ctx: MillContext, job: Job): void {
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
  ctx: MillContext,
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

function stillDone(ctx: MillContext, key: number): boolean {
  return getJob(ctx.db, key)?.state === "done";
}

async function prepareFollowup(
  ctx: MillContext,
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

async function reconcile(ctx: MillContext, key: number, config: Config): Promise<void> {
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
  ctx: MillContext,
  key: number,
  record: RestackRecord,
  config: Config,
): Promise<void> {
  const { base, cut } = record;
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

    try {
      await git(cwd, ["rebase", "--onto", `origin/${base}`, cut]);
    } catch {
      await git(cwd, ["rebase", "--abort"]).catch(() => {});

      return { conflict: true, head: synced.head };
    }

    if (!stillDone(ctx, key)) {
      await git(cwd, ["reset", "--hard", synced.head]);

      return undefined;
    }

    try {
      await git(cwd, ["push", "--force-with-lease", "origin", job.branchName]);
    } catch (error) {
      await git(cwd, ["reset", "--hard", synced.head]);

      throw error;
    }

    return { conflict: false, head: synced.head };
  });

  if (!landed) {
    return;
  }

  if (!landed.conflict) {
    if (!stillDone(ctx, key)) {
      return;
    }

    updateObservation(ctx.db, key, { mergeable: null });
    await landRestack(ctx, key, landed.head, record);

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
    startSha: landed.head,
    resume: false,
    restack: record,
  });
}

async function landRestack(
  ctx: MillContext,
  key: number,
  before: string,
  record: RestackRecord,
): Promise<void> {
  const job = getJob(ctx.db, key);

  if (!job) {
    return;
  }

  const current = job.restack?.base === record.base && job.restack.cut === record.cut;

  // A newer record means the parent merged mid-restack. GitHub already retargeted the PR then,
  // and the old base branch may be gone, so the next restack retargets instead.
  if (current && job.prUrl && job.prBaseBranch !== record.base) {
    await ctx.github.editPrBase(job.repoPath, job.prUrl, record.base);
  }

  updateJob(ctx.db, key, {
    baseBranch: `origin/${record.base}`,
    prBaseBranch: record.base,
    ...(current ? { restack: null } : {}),
  });
  markDependents(ctx, job, { base: job.branchName, cut: before });
}

function queueRun(ctx: MillContext, key: number, nextRun: NextRunRecord): void {
  transition(ctx, key, { from: ["done"], to: "queued", fields: { nextRun } });
}
