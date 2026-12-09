import { setTimeout as sleep } from "node:timers/promises";
import { resolvePaths } from "@openmill/server";
import { streamEvents, type JobList } from "@openmill/server/client";
import pc from "picocolors";
import { connect } from "./connect.ts";
import { formatJobs, listQuery, type ListOptions } from "./jobs.ts";

const CLEAR_SCREEN = "\x1b[H\x1b[2J";
const REFRESH_MS = 30_000;
const MIN_BACKOFF_MS = 500;
const MAX_BACKOFF_MS = 5_000;

function isConnectionError(error: unknown): boolean {
  return error instanceof Error && "code" in error;
}

export async function watch(options: ListOptions): Promise<void> {
  const query = listQuery(options);
  const controller = new AbortController();
  const { signal } = controller;
  const stop = () => controller.abort();
  const tty = process.stdout.isTTY;
  let latest: JobList | undefined;
  let status = "";

  const render = () => {
    if (!latest) {
      return;
    }

    const footer = pc.dim(status || "watching for changes, ctrl-c to exit");

    process.stdout.write(`${tty ? CLEAR_SCREEN : ""}${formatJobs(latest)}\n${tty ? footer : ""}\n`);
  };

  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  process.stdout.on("resize", render);

  const refresh = tty ? setInterval(render, REFRESH_MS) : undefined;
  let backoff = MIN_BACKOFF_MS;

  try {
    await connect();

    while (!signal.aborted) {
      try {
        await streamEvents(resolvePaths().socket, query, {
          signal,
          onEvent: ({ data }) => {
            latest = data;
            status = "";
            backoff = MIN_BACKOFF_MS;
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
        status = "server unavailable, reconnecting…";
        render();
      }

      await sleep(backoff, undefined, { signal }).catch(() => {});
      backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
    }
  } finally {
    clearInterval(refresh);
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    process.stdout.off("resize", render);
  }
}
