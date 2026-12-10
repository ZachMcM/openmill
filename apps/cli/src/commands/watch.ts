import { setTimeout as sleep } from "node:timers/promises";
import type { JobList } from "@openmill/core";
import { Command } from "commander";
import pc from "picocolors";
import { connect } from "../lib/connect.ts";
import {
  addListOptions,
  formatJobs,
  listOptions,
  listQuery,
  type ListFlags,
  type ListOptions,
} from "../lib/jobs.ts";

const CLEAR_SCREEN = "\x1b[H\x1b[2J";
const REFRESH_MS = 30_000;
const MIN_BACKOFF_MS = 500;
const MAX_BACKOFF_MS = 5_000;
const QUIT_KEYS = new Set(["q", "\x03"]);

function isConnectionError(error: unknown): boolean {
  return error instanceof Error && "code" in error;
}

async function watch(options: ListOptions): Promise<void> {
  const query = listQuery(options);
  const controller = new AbortController();
  const { signal } = controller;
  const stop = () => controller.abort();
  const onKey = (key: Buffer) => {
    if (QUIT_KEYS.has(key.toString())) {
      stop();
    }
  };
  const tty = process.stdout.isTTY;
  const rawInput = process.stdin.isTTY;
  let latest: JobList | undefined;
  let status = "";

  const render = () => {
    if (!latest) {
      return;
    }

    const footer = pc.dim(status || "watching for changes, q or ctrl-c to exit");

    process.stdout.write(`${tty ? CLEAR_SCREEN : ""}${formatJobs(latest)}\n${tty ? footer : ""}\n`);
  };

  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  process.stdout.on("resize", render);

  if (rawInput) {
    process.stdin.setRawMode(true);
    process.stdin.on("data", onKey);
    process.stdin.resume();
  }

  const refresh = tty ? setInterval(render, REFRESH_MS) : undefined;
  let backoff = MIN_BACKOFF_MS;

  try {
    const client = await connect();

    while (!signal.aborted) {
      try {
        await client.events.stream(query, {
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

    if (rawInput) {
      process.stdin.off("data", onKey);
      process.stdin.setRawMode(false);
      process.stdin.pause();
    }
  }
}

export function watchCommand(): Command {
  return addListOptions(
    new Command("watch").description("list jobs and keep the list updated as they change"),
  ).action(async (flags: ListFlags) => {
    await watch(listOptions(flags));
  });
}
