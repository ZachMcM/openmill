import { RUNNER_LABELS, type JobSummary } from "@openmill/core";
import pc from "picocolors";
import {
  CANCEL_WARNINGS,
  isCancellableJob,
  isOpenableJob,
  isRequeueableJob,
} from "../../lib/jobs.ts";

export type WatchAction = "open-thread" | "open-pr" | "requeue" | "cancel";

export type WatchKey =
  | { kind: "move"; delta: -1 | 1 }
  | { kind: "action"; action: WatchAction }
  | { kind: "confirm" }
  | { kind: "dismiss" }
  | { kind: "quit" };

export interface WatchNotice {
  tone: "success" | "warn" | "error";
  text: string;
}

export interface WatchViewState {
  selectedKey: string | null;
  selectedIndex: number;
  scrollOffset: number;
  confirmCancelKey: string | null;
  notice: WatchNotice | null;
}

export interface VisibleWindow {
  start: number;
  end: number;
  scrollOffset: number;
}

export function initialWatchState(): WatchViewState {
  return {
    selectedKey: null,
    selectedIndex: 0,
    scrollOffset: 0,
    confirmCancelKey: null,
    notice: null,
  };
}

export function jobKey(job: Pick<JobSummary, "id" | "repo">): string {
  return `${job.repo}\0${job.id}`;
}

export function selectedJob(
  state: WatchViewState,
  jobs: readonly JobSummary[],
): JobSummary | undefined {
  if (state.selectedKey === null) {
    return undefined;
  }

  return jobs[state.selectedIndex];
}

export function confirmCancelJob(
  state: WatchViewState,
  jobs: readonly JobSummary[],
): JobSummary | undefined {
  if (state.confirmCancelKey === null) {
    return undefined;
  }

  return jobs.find((job) => jobKey(job) === state.confirmCancelKey);
}

export function parseKeys(input: string): WatchKey[] {
  const keys: WatchKey[] = [];
  let i = 0;

  while (i < input.length) {
    const ch = input[i];

    if (ch === "\x1b") {
      const next = input[i + 1];

      if (next === undefined || next === "\x1b") {
        keys.push({ kind: "dismiss" });
        i += 1;
        continue;
      }

      if (next === "[") {
        let j = i + 2;

        while (j < input.length && input.charCodeAt(j) >= 0x30 && input.charCodeAt(j) <= 0x3f) {
          j += 1;
        }

        while (j < input.length && input.charCodeAt(j) >= 0x20 && input.charCodeAt(j) <= 0x2f) {
          j += 1;
        }

        if (j < input.length && input.charCodeAt(j) >= 0x40 && input.charCodeAt(j) <= 0x7e) {
          const seq = input.slice(i, j + 1);

          if (seq === "\x1b[A") {
            keys.push({ kind: "move", delta: -1 });
          } else if (seq === "\x1b[B") {
            keys.push({ kind: "move", delta: 1 });
          }

          i = j + 1;
        } else {
          i = j;
        }

        continue;
      }

      if (next === "O") {
        const final = input[i + 2];

        if (final === "A") {
          keys.push({ kind: "move", delta: -1 });
        } else if (final === "B") {
          keys.push({ kind: "move", delta: 1 });
        }

        i += final === undefined ? 2 : 3;
        continue;
      }

      // Alt+key sequence: consume both bytes so it doesn't trigger a plain key action.
      i += 2;
      continue;
    }

    switch (ch) {
      case "\x03":
      case "q":
        keys.push({ kind: "quit" });
        break;
      case "k":
        keys.push({ kind: "move", delta: -1 });
        break;
      case "j":
        keys.push({ kind: "move", delta: 1 });
        break;
      case "o":
        keys.push({ kind: "action", action: "open-thread" });
        break;
      case "p":
        keys.push({ kind: "action", action: "open-pr" });
        break;
      case "r":
        keys.push({ kind: "action", action: "requeue" });
        break;
      case "c":
        keys.push({ kind: "action", action: "cancel" });
        break;
      case "y":
      case "Y":
        keys.push({ kind: "confirm" });
        break;
      case "n":
      case "N":
      case "\r":
      case "\n":
        keys.push({ kind: "dismiss" });
        break;
    }

    i += 1;
  }

  return keys;
}

export function syncWatchState(state: WatchViewState, jobs: readonly JobSummary[]): WatchViewState {
  let selectedIndex = 0;

  if (state.selectedKey !== null) {
    const match = jobs.findIndex((job) => jobKey(job) === state.selectedKey);

    selectedIndex = match === -1 ? Math.min(state.selectedIndex, jobs.length - 1) : match;
  }

  const nextSelected = jobs[selectedIndex];

  if (!nextSelected) {
    return {
      ...state,
      selectedKey: null,
      selectedIndex: 0,
      scrollOffset: 0,
      confirmCancelKey: null,
    };
  }

  const confirmTarget = confirmCancelJob(state, jobs);
  const confirmCancelKey =
    confirmTarget && isCancellableJob(confirmTarget) ? state.confirmCancelKey : null;

  return {
    ...state,
    selectedKey: jobKey(nextSelected),
    selectedIndex,
    confirmCancelKey,
  };
}

export function moveSelection(
  state: WatchViewState,
  jobs: readonly JobSummary[],
  delta: -1 | 1,
): WatchViewState {
  if (jobs.length === 0) {
    return state;
  }

  const selectedIndex = Math.max(0, Math.min(jobs.length - 1, state.selectedIndex + delta));
  const target = jobs[selectedIndex];

  if (!target) {
    return state;
  }

  return {
    ...state,
    selectedKey: jobKey(target),
    selectedIndex,
    notice: null,
  };
}

export function visibleWindow(
  selectedIndex: number,
  scrollOffset: number,
  total: number,
  maxRows: number,
): VisibleWindow {
  if (total === 0 || maxRows <= 0 || total <= maxRows) {
    return { start: 0, end: total, scrollOffset: 0 };
  }

  let offset = Math.max(0, Math.min(scrollOffset, total - maxRows));

  if (selectedIndex < offset) {
    offset = selectedIndex;
  } else if (selectedIndex >= offset + maxRows) {
    offset = selectedIndex - maxRows + 1;
  }

  return { start: offset, end: offset + maxRows, scrollOffset: offset };
}

export function unavailableReason(job: JobSummary, action: WatchAction): string | null {
  switch (action) {
    case "open-thread":
      return isOpenableJob(job) ? null : `${job.id} has no ${RUNNER_LABELS[job.runner]} thread yet`;
    case "open-pr":
      return job.prUrl !== null ? null : `${job.id} has no PR yet`;
    case "requeue":
      if (isRequeueableJob(job)) {
        return null;
      }

      if (job.state === "needs_input") {
        return `${job.id} is waiting for an answer; open its ${RUNNER_LABELS[job.runner]} thread (o)`;
      }

      return `${job.id} is ${job.state} and can't be requeued`;
    case "cancel":
      return isCancellableJob(job) ? null : `${job.id} is ${job.state} and can't be cancelled`;
  }
}

function hint(key: string, label: string, enabled = true): string {
  return enabled ? `${pc.bold(key)} ${label}` : pc.dim(`${key} ${label}`);
}

function formatNotice({ tone, text }: WatchNotice): string {
  switch (tone) {
    case "success":
      return pc.green(text);
    case "warn":
      return pc.yellow(text);
    case "error":
      return pc.red(text);
  }
}

export interface FooterInput {
  selected: JobSummary | undefined;
  confirmCancel: JobSummary | undefined;
  busyLabel: string | null;
  disconnected: boolean;
  notice: WatchNotice | null;
}

export function formatWatchFooter({
  selected,
  confirmCancel,
  busyLabel,
  disconnected,
  notice,
}: FooterInput): string {
  const lines: string[] = [];

  if (confirmCancel) {
    const prompt =
      confirmCancel.state === "running"
        ? `${pc.yellow("cancel")} ${pc.bold(confirmCancel.id)}? ${CANCEL_WARNINGS[confirmCancel.runner]} ${pc.dim("[y/N]")}`
        : `${pc.yellow("cancel")} ${pc.bold(confirmCancel.id)}? ${pc.dim("[y/N]")}`;

    lines.push(prompt);
    lines.push([hint("y", "confirm"), hint("n/esc", "back"), hint("q", "quit")].join("  "));

    return lines.join("\n");
  }

  if (busyLabel) {
    lines.push(pc.dim(busyLabel));
  } else if (disconnected) {
    lines.push(pc.yellow("server unavailable, reconnecting…"));
  } else if (notice) {
    lines.push(formatNotice(notice));
  }

  if (selected) {
    const requeueLabel = selected.state === "awaiting_push" ? "approve" : "requeue";

    lines.push(
      [
        hint("↑/↓ j/k", "move"),
        hint("o", "thread", isOpenableJob(selected)),
        hint("p", "pr", selected.prUrl !== null),
        hint("r", requeueLabel, isRequeueableJob(selected)),
        hint("c", "cancel", isCancellableJob(selected)),
        hint("q", "quit"),
      ].join("  "),
    );
  } else {
    lines.push(`${pc.dim("watching for changes")}  ${hint("q", "quit")}`);
  }

  return lines.join("\n");
}
