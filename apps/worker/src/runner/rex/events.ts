import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import type { WatchListener } from "../types.ts";
import type { Rex } from "./cli.ts";

const MIN_RETRY_MS = 1_000;
const MAX_RETRY_MS = 30_000;

const eventSchema = z.object({ type: z.string(), payload: z.unknown() });

const sessionEventSchema = z.object({
  event: z.object({
    type: z.string(),
    payload: z.object({ block_id: z.string().optional(), name: z.string().optional() }).nullish(),
  }),
});

// Rex keeps a block open when its program fails, so child_exited can come without block_closed.
const BLOCK_EVENTS = new Set(["program_status_changed", "program_status_removed", "child_exited"]);

// Returns the block whose status changed or that closed. Throws when the line isn't a Rex event.
export function changedBlock(line: string): string | undefined {
  const { type, payload } = eventSchema.parse(JSON.parse(line));

  if (type !== "session_event") {
    return undefined;
  }

  const { event } = sessionEventSchema.parse(payload);
  const changed =
    event.type === "block_closed" ||
    (event.type === "block_event" && BLOCK_EVENTS.has(event.payload?.name ?? ""));

  return changed ? event.payload?.block_id : undefined;
}

export function watchEvents(stream: Rex["stream"], listener: WatchListener): () => void {
  const controller = new AbortController();
  const { signal } = controller;

  function handle(line: string): void {
    try {
      const blockId = changedBlock(line);

      if (blockId && listener.isTracked(blockId)) {
        listener.onChange();
      }
    } catch (error) {
      listener.log(`skipped an unreadable Rex event: ${String(error)}`);
    }
  }

  async function follow(): Promise<void> {
    let delay = MIN_RETRY_MS;

    while (!signal.aborted) {
      let connected = false;

      try {
        for await (const line of stream(["events", "--all", "--json"], signal)) {
          if (signal.aborted) {
            return;
          }

          // Rex doesn't announce the connection, but --all reports every client that joins, so
          // the next status check produces a line.
          if (!connected) {
            connected = true;
            delay = MIN_RETRY_MS;
            listener.onConnection(true);
          }

          handle(line);
        }
      } catch (error) {
        if (signal.aborted) {
          return;
        }

        if (connected || delay === MIN_RETRY_MS) {
          listener.log(`Rex events stopped, retrying: ${String(error)}`);
        }
      }

      if (connected) {
        listener.onConnection(false);
      }

      await sleep(delay, undefined, { signal }).catch(() => {});
      delay = Math.min(delay * 2, MAX_RETRY_MS);
    }
  }

  void follow();

  return () => controller.abort();
}
