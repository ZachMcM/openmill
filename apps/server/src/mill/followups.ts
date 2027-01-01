import { existsSync } from "node:fs";
import {
  decideFollowup,
  prNotificationFor,
  pushModeFor,
  resolveRepoConfig,
  type Config,
  type FollowupDecision,
  type PrObservation,
  type StateJob,
  type StateNextRun,
} from "@openmill/core";
import type { ConfigReader } from "../sys/config-store.ts";
import { errorDetail } from "../sys/exec.ts";
import { fastForward, fetchBranch, fetchOriginHead, withRepoLock } from "../sys/git.ts";
import type { MillDeps } from "./context.ts";
import {
  SESSION_OPEN_REASON,
  canStartWork,
  needsInput,
  send,
  sessionBusy,
  transition,
} from "./lifecycle.ts";
import { conflictDecision } from "./pr-events.ts";
import { agentRebasedOnto, completeFollowup, reconcileConflict, restackJob } from "./restack.ts";

export { agentRebasedOnto, completeFollowup };

export interface FollowupRunner {
  run(): void;
  forget(jobKey: number): void;
  close(): Promise<void>;
}

export function createFollowupRunner(ctx: MillDeps, config: ConfigReader): FollowupRunner {
  const preparing = new Set<number>();
  const notifyingReady = new Set<number>();
  const followups = new Set<Promise<void>>();
  const staleHeads = new Map<number, string>();

  function inBackground(job: StateJob, task: () => Promise<void>): void {
    preparing.add(job.key);

    const pending = task()
      .catch(async (error: unknown) => {
        ctx.log(`follow-up for ${job.id} failed: ${String(error)}`);
        await needsInput(ctx, job.key, errorDetail(error)).catch((patchError: unknown) =>
          ctx.log(`marking ${job.id} needs_input failed: ${String(patchError)}`),
        );
      })
      .finally(() => {
        preparing.delete(job.key);
        followups.delete(pending);
        ctx.onSchedule();
      });

    followups.add(pending);
  }

  function trackReadyNotification(job: StateJob): void {
    const observation = observationOf(ctx, job);
    const stored = ctx.state.getObservation(job.key);

    if (
      !observation ||
      !stored ||
      notifyingReady.has(job.key) ||
      stored.readyNotifiedSha === observation.headSha ||
      prNotificationFor(job.state, observation) !== "ready_for_review"
    ) {
      return;
    }

    notifyingReady.add(job.key);

    const pending = ctx.state
      .updateObservation(job.key, { readyNotifiedSha: observation.headSha })
      .then(() => {
        send(ctx, "ready_for_review", job.key, "every check passed");
      })
      .catch((error: unknown) => {
        ctx.log(`recording ready notification for ${job.id} failed: ${String(error)}`);
      })
      .finally(() => {
        notifyingReady.delete(job.key);
        followups.delete(pending);
      });

    followups.add(pending);
  }

  return {
    run() {
      const snapshot = config.get();

      for (const job of ctx.state.ownedJobs()) {
        if (!canStartWork(job)) {
          continue;
        }

        trackReadyNotification(job);

        // A job whose runner is gone is history, so its branch and worktree stay as they are.
        if (preparing.has(job.key) || !ctx.runners[job.runner]) {
          continue;
        }

        const { restack } = job;

        if (restack) {
          inBackground(job, () => restackJob(ctx, job.key, restack, snapshot));
        } else if (conflictDecision(ctx, job, storedMergeable(ctx, job)) === "reconcile") {
          inBackground(job, () => reconcileConflict(ctx, job.key, snapshot));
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

function storedMergeable(ctx: MillDeps, job: StateJob): boolean | null {
  const row = ctx.state.getObservation(job.key);

  return row?.prUrl === job.prUrl ? row.mergeable : null;
}

function observationOf(ctx: MillDeps, job: StateJob): PrObservation | undefined {
  const row = ctx.state.getObservation(job.key);

  return row && row.prUrl === job.prUrl ? { ...row } : undefined;
}

function decide(
  ctx: MillDeps,
  job: StateJob,
  config: Config,
  staleHeads: ReadonlyMap<number, string>,
): FollowupDecision {
  return decideFollowup({
    state: job.state,
    observation: observationOf(ctx, job),
    runs: ctx.state.runsFor(job.key),
    attempts: resolveRepoConfig(config, job.repoPath).followup_attempts,
    staleHead: staleHeads.get(job.key),
  });
}

async function prepareFollowup(
  ctx: MillDeps,
  key: number,
  config: Config,
  staleHeads: Map<number, string>,
): Promise<void> {
  const job = ctx.state.getJob(key);

  if (!job) {
    return;
  }

  const deferWorktree = job.threadId === null && !existsSync(job.worktreePath);
  const remoteHead = await withRepoLock(job.repoPath, () =>
    deferWorktree ? fetchOriginHead(job.repoPath, job.branchName) : fetchBranch(job),
  );
  const observed = ctx.state.getObservation(key)?.headSha;

  if (observed && observed !== remoteHead) {
    staleHeads.set(key, observed);
  }

  const current = ctx.state.getJob(key);
  const decision = current ? decide(ctx, current, config, staleHeads) : { action: "none" as const };

  if (decision.action === "none") {
    return;
  }

  if (decision.action === "exhausted") {
    await needsInput(ctx, key, decision.reason, true);

    return;
  }

  if (await sessionBusy(ctx, job)) {
    await needsInput(ctx, key, SESSION_OPEN_REASON);

    return;
  }

  let startSha = remoteHead;

  if (!deferWorktree) {
    const synced = await fastForward(job.worktreePath, job.branchName);

    if ("problem" in synced) {
      await needsInput(ctx, key, synced.problem);

      return;
    }

    startSha = synced.head;
  }

  await queueRun(ctx, key, {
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

async function queueRun(ctx: MillDeps, key: number, nextRun: StateNextRun): Promise<void> {
  if (canStartWork(ctx.state.getJob(key))) {
    await transition(ctx, key, { from: ["done"], to: "queued", fields: { nextRun } });
  }
}
