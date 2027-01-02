import {
  attachHint,
  runnerDescriptor,
  type NotificationEvent,
  type StateJob,
} from "@openmill/core";
import type { ConfigReader } from "../sys/config-store.ts";
import { createDesktop } from "./desktop.ts";
import type { NotificationPayload } from "./types.ts";

export type Notify = (payload: NotificationPayload) => void;

export interface NotifyOptions {
  config: ConfigReader;
  log: (message: string) => void;
  notifierApp: string;
  iconPath?: string;
}

export function notificationPayload(
  event: NotificationEvent,
  job: StateJob,
  reason: string | null,
): NotificationPayload {
  return {
    event,
    job: job.id,
    reason,
    pr_url: job.prUrl,
    thread_link: job.threadLink,
    // An agent runner's label is a command, which the attach hint already covers.
    session_label: runnerDescriptor(job.runner).kind === "agent" ? null : job.sessionLabel,
    open: attachHint(job) ?? `openmill show ${job.id}`,
  };
}

export function createNotify({ config, log, notifierApp, iconPath }: NotifyOptions): Notify {
  const desktop = createDesktop({ notifierApp, iconPath });

  return (payload) => {
    if (!config.get().notify_desktop) {
      return;
    }

    desktop(payload).catch((error: unknown) =>
      log(
        `notification to desktop failed: ${error instanceof Error ? error.message : String(error)}`,
      ),
    );
  };
}
