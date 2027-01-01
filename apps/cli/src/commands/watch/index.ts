import { setTimeout as sleep } from "node:timers/promises";
import {
  LOCAL_SERVER,
  isJobRow,
  jobTree,
  resolvePaths,
  type JobDetail,
  type JobList,
  type JobSummary,
  type TreeRow,
} from "@openmill/core";
import type { Client } from "@openmill/worker/client";
import { readConfig } from "@openmill/worker/config";
import { Command } from "commander";
import pc from "picocolors";
import { connect } from "../../lib/connect.ts";
import {
  addListOptions,
  cancelNote,
  formatJobs,
  listOptions,
  listQuery,
  type ListFlags,
  type ListOptions,
} from "../../lib/jobs.ts";
import { openUrl } from "../../lib/system.ts";
import { isInteractive } from "../../lib/ui.ts";
import { formatDetail } from "./detail.ts";
import {
  confirmCancelJob,
  fitFrame,
  formatWatchFooter,
  initialWatchState,
  jobKey,
  moveSelection,
  parseKeys,
  selectedJob,
  syncWatchState,
  toggleDetail,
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
const WRAP_OFF = "\x1b[?7l";
const WRAP_ON = "\x1b[?7h";
const REFRESH_MS = 30_000;
const MIN_BACKOFF_MS = 500;
const MAX_BACKOFF_MS = 5_000;

const WATCH_HELP = `
Keys (in a terminal):
  ↑/↓, j/k   select a job
  i, enter   show or hide the selected job's details
  p          open the selected job's PR in the browser
  r          requeue a failed/needs_input job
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
  const showWorker = (await readConfig(resolvePaths().config)).activeServer !== LOCAL_SERVER;
  const controller = new AbortController();
  const { signal } = controller;
  const stop = () => controller.abort();
  const tty = Boolean(process.stdout.isTTY);
  const rawInput = Boolean(process.stdin.isTTY);
  const interactive = isInteractive();

  let client: Client | undefined;
  let latest: JobList | undefined;
  let rows: TreeRow[] = [];
  // In the order the tree shows them, which is the order ↑ and ↓ move through.
  let jobs: JobSummary[] = [];
  let detail: JobDetail | undefined;
  let detailRequest = 0;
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
      process.stdout.write(`${formatJobs(latest, { showWorker })}\n\n`);

      return;
    }

    if (!interactive) {
      const footer = pc.dim(
        disconnected ? "server unavailable, reconnecting…" : "watching for changes, ctrl-c to exit",
      );

      process.stdout.write(paintTty(`${formatJobs(latest, { showWorker })}\n${footer}`, fullClear));
      fullClear = false;

      return;
    }

    const selected = selectedJob(view, jobs);
    const confirmCancel = confirmCancelJob(view, jobs);
    const footer = formatWatchFooter({
      selected,
      confirmCancel,
      busyLabel,
      disconnected,
      notice: view.notice,
    });
    let panel = selected && view.detailOpen ? `\n${formatDetail(selected, detail)}` : undefined;
    let window: { start: number; end: number } | undefined;

    if (selected && process.stdout.rows) {
      const frame = fitFrame({
        terminal: { rows: process.stdout.rows, columns: process.stdout.columns },
        tableRows: rows.length,
        hiddenNote: latest.hidden > 0,
        detail: panel,
        footer,
      });
      const selectedRow = rows.findIndex((row) => isJobRow(row) && row.job === selected);
      const nextWindow = visibleWindow(rows, selectedRow, view.scrollOffset, frame.maxRows);

      view = { ...view, scrollOffset: nextWindow.scrollOffset };
      panel = frame.detail;
      window = nextWindow;
    }

    const body = formatJobs(latest, { selected, window, showWorker });
    const below = panel === undefined ? footer : `${panel}\n${footer}`;

    // Each table row has to stay on one line for the frame to fit.
    process.stdout.write(paintTty(`${WRAP_OFF}${body}${WRAP_ON}\n${below}`, fullClear));
    fullClear = false;
  };

  const loadDetail = () => {
    const job = selectedJob(view, jobs);
    const request = ++detailRequest;

    if (!client || !job || !view.detailOpen) {
      detail = undefined;

      return;
    }

    if (detail && jobKey(detail) !== jobKey(job)) {
      detail = undefined;
    }

    void client.jobs
      .get(job.id, { repoId: job.repoId })
      .then((loaded) => {
        if (request === detailRequest) {
          detail = loaded;
          render();
        }
      })
      .catch((error: unknown) => {
        if (request === detailRequest) {
          setNotice({ tone: "error", text: errorText(error) });
        }
      });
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
      const result = await activeClient.jobs.cancel(job.id, { repoId: job.repoId });

      const note = cancelNote(job.id, result);
      const outcome = result.offlineWorker === undefined ? `is ${result.state}; ` : "";

      return {
        tone: result.stillRunning ? "warn" : "success",
        text: note ? `${job.id} ${outcome}${note}` : `${job.id} is ${result.state}`,
      };
    });
  };

  const triggerAction = (activeClient: Client, action: WatchAction) => {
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

    runAction(`requeueing ${job.id}…`, async () => {
      const result = await activeClient.jobs.requeue(job.id, { repoId: job.repoId });

      if (result.reopened) {
        return {
          tone: "success",
          text: result.sessionLabel
            ? `reopened ${job.id} in ${result.sessionLabel}`
            : `reopened session for ${job.id}`,
        };
      }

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

    // The worker may come back on another server, where the same ID is a different job.
    if (disconnected && key.kind === "action") {
      return;
    }

    if (view.confirmCancelKey !== null) {
      if (key.kind === "confirm") {
        const target = confirmCancelJob(view, jobs);

        view = { ...view, confirmCancelKey: null };

        if (target && unavailableReason(target, "cancel") === null) {
          executeCancel(client, target);
        } else {
          render();
        }

        return;
      }

      if (key.kind === "dismiss" || key.kind === "deny" || key.kind === "enter") {
        view = { ...view, confirmCancelKey: null };
        render();
      }

      return;
    }

    switch (key.kind) {
      case "move":
        view = moveSelection(view, jobs, key.delta);
        loadDetail();
        render();
        break;
      case "action":
        triggerAction(client, key.action);
        break;
      case "details":
      case "enter":
        view = toggleDetail(view);
        loadDetail();
        render();
        break;
      case "dismiss":
        view = { ...view, detailOpen: false, notice: null };
        loadDetail();
        render();
        break;
      case "deny":
        setNotice(null);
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
            rows = jobTree(data.jobs);
            jobs = rows.filter(isJobRow).map((row) => row.job);
            disconnected = false;
            backoff = MIN_BACKOFF_MS;
            view = syncWatchState(reconnected ? { ...view, notice: null } : view, jobs);
            loadDetail();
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
        view = { ...view, confirmCancelKey: null };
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
