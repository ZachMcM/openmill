import { checksSucceeded, type PrObservation } from "./observation.ts";
import { isRunner, type RecordedRunner } from "./runners.ts";
import { FINISHED_STATES, type JobState } from "./states.ts";

export const NOTIFICATION_EVENTS = [
  "needs_input",
  "failed",
  "ready_for_review",
  "followup_ready",
  "followups_exhausted",
  "pr_opened",
] as const;

export type NotificationEvent = (typeof NOTIFICATION_EVENTS)[number];

const TRANSITION_EVENTS: Partial<Record<JobState, NotificationEvent>> = {
  needs_input: "needs_input",
  failed: "failed",
  awaiting_push: "followup_ready",
};

export function notificationFor(
  from: JobState,
  to: JobState,
  exhausted = false,
): NotificationEvent | null {
  if (from === to) {
    return null;
  }

  return exhausted && to === "needs_input"
    ? "followups_exhausted"
    : (TRANSITION_EVENTS[to] ?? null);
}

export function prNotificationFor(
  state: JobState,
  observation: PrObservation,
): NotificationEvent | null {
  return state === "done" && checksSucceeded(observation.checks) ? "ready_for_review" : null;
}

// The command that opens a job's session, or null when it has none left to open.
export function attachHint(job: {
  id: string;
  state: string;
  runner: RecordedRunner;
  threadId: string | null;
}): string | null {
  return job.threadId !== null &&
    isRunner(job.runner) &&
    !FINISHED_STATES.includes(job.state as JobState)
    ? `openmill attach ${job.id}`
    : null;
}
