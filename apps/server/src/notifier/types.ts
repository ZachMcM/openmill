import type { NotificationEvent } from "@openmill/core";

export interface NotificationPayload {
  event: NotificationEvent;
  job: string;
  reason: string | null;
  pr_url: string | null;
  open: string;
}

export const EVENT_LABELS: Record<NotificationEvent, string> = {
  needs_input: "needs input",
  needs_permission: "waiting for permission",
  failed: "failed",
  ready_for_review: "ready for review",
  followup_ready: "follow-up ready to push",
  followups_exhausted: "follow-ups exhausted",
  pr_opened: "draft PR opened",
};
