import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { desktopBody, desktopTitle } from "./message.ts";
import type { NotificationPayload } from "./types.ts";

export interface DesktopNotifierOptions {
  notifierApp: string;
  iconPath?: string;
}

export function createDesktop({
  notifierApp,
  iconPath,
}: DesktopNotifierOptions): (payload: NotificationPayload) => Promise<void> {
  let missing = false;

  return (payload) => {
    if (missing) {
      return Promise.resolve();
    }

    const invocation = desktopCommand(payload, notifierApp, iconPath);

    if (!invocation) {
      return Promise.resolve();
    }

    const { command, args } = invocation;

    return new Promise((resolve, reject) => {
      execFile(command, args, (error) => {
        if (!error) {
          resolve();
        } else if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          missing = true;
          reject(
            new Error(
              `${command} was not found, so desktop notifications are off until the server restarts`,
            ),
          );
        } else {
          reject(error);
        }
      });
    });
  };
}

function desktopCommand(
  payload: NotificationPayload,
  notifierApp: string,
  iconPath?: string,
): { command: string; args: string[] } | undefined {
  const title = desktopTitle(payload);
  const body = desktopBody(payload);

  if (process.platform === "darwin") {
    if (!existsSync(join(notifierApp, "Contents", "MacOS", "openmill-notify"))) {
      return undefined;
    }

    const args = [
      "-n",
      "-g",
      "-a",
      notifierApp,
      "--args",
      "--title",
      title,
      "--body",
      body,
      "--group",
      `openmill-${payload.job}`,
    ];

    const url = notificationUrl(payload);

    if (url) {
      args.push("--url", url);
    }

    return { command: "open", args };
  }

  const args = ["-a", "openmill"];

  if (iconPath && existsSync(iconPath)) {
    args.push("-i", iconPath);
  }

  args.push("--", title, body);

  return { command: "notify-send", args };
}

function notificationUrl(payload: NotificationPayload): string | null | undefined {
  switch (payload.event) {
    case "pr_opened":
    case "ready_for_review":
      return payload.pr_url ?? payload.thread_link;
    case "needs_input":
    case "followup_ready":
    case "failed":
    case "followups_exhausted":
      return payload.thread_link ?? payload.pr_url;
    default: {
      const exhaustive: never = payload.event;

      return exhaustive;
    }
  }
}
