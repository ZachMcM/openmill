import type { Config, NotificationEvent } from "@openmill/core";
import type { Job } from "@openmill/db";
import { createDesktop } from "./desktop.ts";
import type { NotificationPayload } from "./types.ts";

export type Notify = (payload: NotificationPayload, config: Config) => void;

export interface NotifyOptions {
  log: (message: string) => void;
  notifierApp: string;
  iconPath?: string;
}

export function notificationPayload(
  event: NotificationEvent,
  job: Job,
  reason: string | null,
): NotificationPayload {
  return {
    event,
    job: job.id,
    reason,
    pr_url: job.prUrl,
    thread_link: job.threadLink,
    open: `openmill open ${job.id}`,
  };
}

export function createNotify({ log, notifierApp, iconPath }: NotifyOptions): Notify {
  const desktop = createDesktop({ notifierApp, iconPath });

  return (payload, config) => {
    if (!config.notify_desktop) {
      return;
    }

    desktop(payload).catch((error: unknown) =>
      log(
        `notification to desktop failed: ${error instanceof Error ? error.message : String(error)}`,
      ),
    );
  };
}
