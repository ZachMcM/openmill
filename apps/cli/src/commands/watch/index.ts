import { setTimeout as sleep } from "node:timers/promises";
import type { JobList, JobSummary } from "@openmill/core";
import type { Client } from "@openmill/server/client";
import { Command } from "commander";
import pc from "picocolors";
import { connect } from "../../lib/connect.ts";
import {
  addListOptions,
  formatJobs,
  listOptions,
  listQuery,
  type ListFlags,
  type ListOptions,
} from "../../lib/jobs.ts";
import { openUrl } from "../../lib/system.ts";
import { isInteractive } from "../../lib/ui.ts";
import {
  confirmCancelJob,
  formatWatchFooter,
  initialWatchState,
  jobKey,
  moveSelection,
  parseKeys,
  selectedJob,
  syncWatchState,
  unavailableReason,
  visibleWindow,
  type WatchAction,
  type WatchKey,
  type WatchNotice,
} from "./state.ts";

const HOME = "\x1b[H";
const CLEAR_SCREEN = "\x1b[H\x1b[2J";
const CLEAR_LINE = "\x1b[K";
const CLEAR_BELOW = "\x1b[J";
const HIDE_CURSOR = "\x1b[?25l";
const SHOW_CURSOR = "\x1b[?25h";
const REFRESH_MS = 30_000;
const MIN_BACKOFF_MS = 500;
const MAX_BACKOFF_MS = 5_000;

const WATCH_HELP = `
Keys (in a terminal):
  ↑/↓, j/k   select a job
  o          open the selected job's T3 Code thread
  p          open the selected job's PR in the browser
  r          requeue a failed/needs_input job, or approve an awaiting_push job
  c          cancel the selected job (asks to confirm)
  q, Ctrl-C  exit`;

function isConnectionError(error: unknown): boolean {
  return error instanceof Error && "code" in error;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function paintTty(frame: string, fullClear: boolean): string {
  const prefix = fullClear ? CLEAR_SCREEN : HOME;
  const body = frame
    .split("\n")
    .map((line) => `${line}${CLEAR_LINE}`)
    .join("\n");

  return `${prefix}${body}\n${CLEAR_BELOW}`;
}

async function watch(options: ListOptions): Promise<void> {
  const query = listQuery(options);
  const controller = new AbortController();
  const { signal } = controller;
  const stop = () => controller.abort();
  const tty = Boolean(process.stdout.isTTY);
  const rawInput = Boolean(process.stdin.isTTY);
  const interactive = isInteractive();

  let client: Client | undefined;
  let latest: JobList | undefined;
  let view = initialWatchState();
  let busyLabel: string | null = null;
  let disconnected = false;
  let fullClear = true;
  let cursorHidden = false;

  const render = () => {
    if (!latest || signal.aborted) {
      return;
    }

    if (!tty) {
      process.stdout.write(`${formatJobs(latest)}\n\n`);

      return;
    }

    if (!interactive) {
      const footer = pc.dim(
        disconnected ? "server unavailable, reconnecting…" : "watching for changes, ctrl-c to exit",
      );

      process.stdout.write(paintTty(`${formatJobs(latest)}\n${footer}`, fullClear));
      fullClear = false;

      return;
    }

    const jobs = latest.jobs;
    const selected = selectedJob(view, jobs);
    const confirmCancel = confirmCancelJob(view, jobs);
    const footer = formatWatchFooter({
      selected,
      confirmCancel,
      busyLabel,
      disconnected,
      notice: view.notice,
    });
    let window: { start: number; end: number } | undefined;

    if (jobs.length > 0 && process.stdout.rows) {
      const footerLines = footer.split("\n").length;
      const hiddenLines = latest.hidden > 0 ? 1 : 0;
      const baseChrome = 1 + hiddenLines + footerLines + 1;
      const rowsWithoutIndicator = Math.max(1, process.stdout.rows - baseChrome);
      const maxRows =
        jobs.length > rowsWithoutIndicator
          ? Math.max(1, rowsWithoutIndicator - 1)
          : rowsWithoutIndicator;
      const nextWindow = visibleWindow(view.selectedIndex, view.scrollOffset, jobs.length, maxRows);

      view = { ...view, scrollOffset: nextWindow.scrollOffset };
      window = nextWindow;
    }

    const body = formatJobs(latest, {
      selectedIndex: selected ? view.selectedIndex : undefined,
      window,
    });

    process.stdout.write(paintTty(`${body}\n${footer}`, fullClear));
    fullClear = false;
  };

  const setNotice = (notice: WatchNotice | null) => {
    view = { ...view, notice };
    render();
  };

  const runAction = (label: string, task: () => Promise<WatchNotice>) => {
    busyLabel = label;
    view = { ...view, notice: null };
    render();

    void task()
      .then((notice) => {
        busyLabel = null;
        view = { ...view, notice };
        render();
      })
      .catch((error: unknown) => {
        busyLabel = null;
        view = { ...view, notice: { tone: "error", text: errorText(error) } };
        render();
      });
  };

  const executeCancel = (activeClient: Client, job: JobSummary) => {
    runAction(`cancelling ${job.id}…`, async () => {
      const result = await activeClient.jobs.cancel(job.id, job.repo);

      if (result.stillRunning) {
        const thread = result.threadLink ?? result.threadId;

        return {
          tone: "warn",
          text: `${job.id} is ${result.state}; T3 Code turn still running${thread ? `: ${thread}` : ""}`,
        };
      }

      return { tone: "success", text: `${job.id} is ${result.state}` };
    });
  };

  const triggerAction = (
    activeClient: Client,
    jobs: readonly JobSummary[],
    action: WatchAction,
  ) => {
    if (busyLabel !== null) {
      return;
    }

    const job = selectedJob(view, jobs);

    if (!job) {
      return;
    }

    const reason = unavailableReason(job, action);

    if (reason) {
      setNotice({ tone: "warn", text: reason });

      return;
    }

    if (action === "cancel") {
      view = { ...view, confirmCancelKey: jobKey(job), notice: null };
      render();

      return;
    }

    if (action === "open-pr") {
      const prUrl = job.prUrl;

      if (!prUrl) {
        return;
      }

      runAction(`opening PR for ${job.id}…`, async () => {
        await openUrl(prUrl);

        return { tone: "success", text: `opened PR for ${job.id}` };
      });

      return;
    }

    if (action === "open-thread") {
      runAction(`opening thread for ${job.id}…`, async () => {
        const { hint } = await activeClient.jobs.open(job.id, job.repo);

        return {
          tone: "success",
          text: hint ? `${job.id} is in ${hint}` : `opened thread for ${job.id}`,
        };
      });

      return;
    }

    const verb = job.state === "awaiting_push" ? "approving" : "requeueing";

    runAction(`${verb} ${job.id}…`, async () => {
      const result = await activeClient.jobs.requeue(job.id, job.repo);

      return { tone: "success", text: `${job.id} is ${result.state}` };
    });
  };

  const handleKey = (key: WatchKey) => {
    if (key.kind === "quit") {
      stop();

      return;
    }

    if (!interactive || !latest || !client) {
      return;
    }

    if (view.confirmCancelKey !== null) {
      if (key.kind === "confirm") {
        const target = confirmCancelJob(view, latest.jobs);

        view = { ...view, confirmCancelKey: null };

        if (target && unavailableReason(target, "cancel") === null) {
          executeCancel(client, target);
        } else {
          render();
        }

        return;
      }

      if (key.kind === "dismiss") {
        view = { ...view, confirmCancelKey: null };
        render();
      }

      return;
    }

    switch (key.kind) {
      case "move":
        view = moveSelection(view, latest.jobs, key.delta);
        render();
        break;
      case "action":
        triggerAction(client, latest.jobs, key.action);
        break;
      case "dismiss":
        if (view.notice !== null) {
          setNotice(null);
        }

        break;
      case "confirm":
        break;
    }
  };

  const onKey = (chunk: Buffer) => {
    for (const key of parseKeys(chunk.toString("utf8"))) {
      handleKey(key);

      if (signal.aborted) {
        return;
      }
    }
  };

  const onResize = () => {
    fullClear = true;
    render();
  };

  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  process.stdout.on("resize", onResize);

  if (rawInput) {
    process.stdin.setRawMode(true);
    process.stdin.on("data", onKey);
    process.stdin.resume();
  }

  const refresh = tty ? setInterval(render, REFRESH_MS) : undefined;
  let backoff = MIN_BACKOFF_MS;

  try {
    client = await connect();

    if (tty && !signal.aborted) {
      process.stdout.write(HIDE_CURSOR);
      cursorHidden = true;
    }

    while (!signal.aborted) {
      try {
        await client.events.stream(query, {
          signal,
          onEvent: ({ data }) => {
            const reconnected = disconnected;

            latest = data;
            disconnected = false;
            backoff = MIN_BACKOFF_MS;
            view = syncWatchState(reconnected ? { ...view, notice: null } : view, data.jobs);
            render();
          },
        });
      } catch (error) {
        if (!isConnectionError(error)) {
          throw error;
        }
      }

      if (signal.aborted) {
        break;
      }

      if (tty) {
        disconnected = true;
        render();
      }

      await sleep(backoff, undefined, { signal }).catch(() => {});
      backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
    }
  } finally {
    clearInterval(refresh);
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    process.stdout.off("resize", onResize);

    if (rawInput) {
      process.stdin.off("data", onKey);
      process.stdin.setRawMode(false);
      process.stdin.pause();
    }

    if (cursorHidden) {
      process.stdout.write(SHOW_CURSOR);
    }
  }
}

export function watchCommand(): Command {
  return addListOptions(
    new Command("watch")
      .description("watch jobs live and act on the selected job")
      .addHelpText("after", WATCH_HELP),
  ).action(async (flags: ListFlags) => {
    await watch(listOptions(flags));
  });
}
