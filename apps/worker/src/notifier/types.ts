import type { NotificationEvent } from "@openmill/core";

export interface NotificationPayload {
  event: NotificationEvent;
  job: string;
  reason: string | null;
  pr_url: string | null;
  thread_link?: string | null;
  session_label: string | null;
  // The command that opens the job's session, or shows the job if it has none.
  open: string;
}

export const EVENT_LABELS: Record<NotificationEvent, string> = {
  needs_input: "needs input",
  failed: "failed",
  ready_for_review: "ready for review",
  followup_ready: "changes ready to push",
  followups_exhausted: "follow-ups exhausted",
  pr_opened: "draft PR opened",
};
