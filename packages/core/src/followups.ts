import type { Config, PushMode } from "./config.ts";
import { checksFinished, failingChecks, type PrObservation } from "./observation.ts";
import type { JobState } from "./states.ts";

export type RunKind = "feature" | "followup" | "restack";

export interface FollowupTrigger {
  reviewId: string | null;
  threads: string[];
  checks: string[];
  headSha: string;
  // The latest comment on each thread when the run triggered. Missing on runs from older versions.
  threadComments?: Record<string, string>;
  // The replies the agent left on those threads, so they don't trigger another run.
  handledComments?: Record<string, string>;
  changesRequestedReviewId?: string | null;
}

export interface PastRun {
  kind: RunKind;
  trigger: FollowupTrigger | null;
  startSha?: string | null;
  restack?: { base: string; cut: string; baseSha?: string } | null;
}

export interface FollowupInput {
  state: JobState;
  observation: PrObservation | undefined;
  runs: readonly PastRun[];
  attempts: number;
  staleHead?: string;
}

export type FollowupDecision =
  | { action: "none" }
  | { action: "run"; trigger: FollowupTrigger }
  | { action: "exhausted"; reason: string };

function problem(trigger: FollowupTrigger): string {
  return JSON.stringify([
    trigger.checks.toSorted(),
    trigger.threads.toSorted(),
    trigger.changesRequestedReviewId ?? null,
  ]);
}

// Resuming a run, after a restart or an approval, copies its trigger, so it isn't a new attempt.
export function followupAttempts(runs: readonly PastRun[], trigger: FollowupTrigger): number {
  const attempts = new Set<string>();

  for (const run of runs.toReversed()) {
    if (run.kind !== "followup" || !run.trigger || problem(run.trigger) !== problem(trigger)) {
      break;
    }

    attempts.add(`${run.trigger.reviewId}|${run.trigger.headSha}`);
  }

  return attempts.size;
}

export function conflictAttempts(runs: readonly PastRun[], base: string, baseSha: string): number {
  const attempts = new Set<string | null | undefined>();

  for (const run of runs.toReversed()) {
    if (run.kind !== "restack" || run.restack?.base !== base || run.restack.baseSha !== baseSha) {
      break;
    }

    attempts.add(run.startSha);
  }

  return attempts.size;
}

function openItems(trigger: FollowupTrigger): string {
  return [
    trigger.checks.length > 0 ? `failing checks ${trigger.checks.join(", ")}` : undefined,
    trigger.threads.length > 0 ? `unresolved threads ${trigger.threads.join(", ")}` : undefined,
    trigger.changesRequestedReviewId
      ? `changes requested in review ${trigger.changesRequestedReviewId}`
      : undefined,
  ]
    .filter(Boolean)
    .join("; ");
}

function handledThread(trigger: FollowupTrigger, thread: string, comment: string): boolean {
  // Older runs didn't record comments, so a thread they took on stays handled.
  if (!trigger.threadComments) {
    return trigger.threads.includes(thread);
  }

  return (
    trigger.threadComments[thread] === comment || trigger.handledComments?.[thread] === comment
  );
}

export function decideFollowup(input: FollowupInput): FollowupDecision {
  const { observation, runs } = input;

  if (input.state !== "done" || observation?.state !== "OPEN") {
    return { action: "none" };
  }

  const followups = runs.flatMap((run) =>
    run.kind === "followup" && run.trigger ? [run.trigger] : [],
  );
  const comments = Object.entries(observation.threadComments).filter(
    ([thread, comment]) => !followups.some((trigger) => handledThread(trigger, thread, comment)),
  );
  const requested = observation.changesRequestedReviewId;
  const changesRequestedReviewId = followups.some(
    (trigger) => trigger.changesRequestedReviewId === requested || trigger.reviewId === requested,
  )
    ? null
    : requested;
  const review = comments.length > 0 || changesRequestedReviewId !== null;
  const failing = observation.headSha === input.staleHead ? [] : failingChecks(observation.checks);
  const ci =
    failing.length > 0 &&
    !followups.some(
      (trigger) => trigger.headSha === observation.headSha && trigger.checks.length > 0,
    );

  if (!review && !ci) {
    return { action: "none" };
  }

  const trigger: FollowupTrigger = {
    reviewId: review ? observation.latestReviewId : null,
    threads: comments.map(([thread]) => thread),
    checks: ci ? failing : [],
    headSha: observation.headSha,
    threadComments: Object.fromEntries(comments),
    changesRequestedReviewId,
  };
  const attempts = followupAttempts(runs, trigger);

  if (attempts >= input.attempts) {
    return {
      action: "exhausted",
      reason: `${attempts} follow-up runs didn't fix ${openItems(trigger)}`,
    };
  }

  return { action: "run", trigger };
}

// A reviewer can reply while the run works, so only comments from the agent's login are handled.
export function recordReplies(
  trigger: FollowupTrigger,
  observation: PrObservation,
): FollowupTrigger {
  const replies = Object.entries(observation.threadComments).filter(
    ([thread]) => trigger.threads.includes(thread) && observation.viewerThreads?.includes(thread),
  );

  return { ...trigger, handledComments: Object.fromEntries(replies) };
}

export function triggerCleared(trigger: FollowupTrigger, observation: PrObservation): boolean {
  const failing = failingChecks(observation.checks);
  const checksPassed =
    trigger.checks.length === 0 ||
    (checksFinished(observation.checks) &&
      !trigger.checks.some((check) => failing.includes(check)));
  // Nothing on GitHub marks a review body as addressed, so only a newer review or approval clears it.
  const changesCleared =
    !trigger.changesRequestedReviewId ||
    observation.state !== "OPEN" ||
    observation.changesRequestedReviewId !== trigger.changesRequestedReviewId;

  return (
    checksPassed &&
    changesCleared &&
    !trigger.threads.some((thread) => observation.unresolvedThreads.includes(thread))
  );
}

export function pushModeFor(
  trigger: FollowupTrigger,
  config: Pick<Config, "review_push" | "ci_push">,
): PushMode {
  const feedback = trigger.threads.length > 0 || Boolean(trigger.changesRequestedReviewId);
  const review = feedback && config.review_push === "wait";
  const ci = trigger.checks.length > 0 && config.ci_push === "wait";

  return review || ci ? "wait" : "auto";
}

export interface BranchState {
  progressed: boolean;
  unpushed: boolean;
  dirty: boolean;
}

export type FollowupOutcome = "done" | "awaiting_push" | "needs_input";

export function followupOutcome(branch: BranchState, gateClosed: boolean): FollowupOutcome {
  if (branch.progressed && !branch.dirty) {
    if (!branch.unpushed) {
      return "done";
    }

    if (gateClosed) {
      return "awaiting_push";
    }
  }

  return "needs_input";
}

export function editTurnOutcome(branch: BranchState): "done" | "needs_input" {
  return !branch.dirty && !branch.unpushed ? "done" : "needs_input";
}
