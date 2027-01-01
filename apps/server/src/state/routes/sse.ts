import type { Context } from "hono";
import { streamSSE, type SSEStreamingApi } from "hono/streaming";
import type { EventBus } from "../../sys/events.ts";

const KEEPALIVE_MS = 15_000;

export interface SnapshotStreamOptions<T> {
  events: EventBus;
  shutdown: AbortSignal;
  read: () => T;
  onClose?: () => void;
}

export function respondSnapshotStream<T>(
  c: Context,
  { events, shutdown, read, onClose }: SnapshotStreamOptions<T>,
) {
  let dirty = false;
  let started = false;
  let flushing = false;
  let flush: (() => void) | undefined;

  // Subscribe before capturing the initial snapshot so mutations emitted while the first
  // write is pending are flushed as updates rather than dropped.
  const unsubscribe = events.subscribe(() => {
    dirty = true;

    if (started && !flushing) {
      flush?.();
    }
  });

  let initial: T;

  try {
    initial = read();
  } catch (error) {
    unsubscribe();
    onClose?.();
    throw error;
  }

  const ended = AbortSignal.any([shutdown, c.req.raw.signal]);

  return streamSSE(c, async (stream: SSEStreamingApi) => {
    let sent = "";
    const done = Promise.withResolvers<void>();

    async function write(event: "snapshot" | "update", payload: T): Promise<void> {
      const data = JSON.stringify(payload);

      if (data !== sent) {
        sent = data;
        await stream.writeSSE({ event, data });
      }
    }

    async function drain(): Promise<void> {
      flushing = true;

      try {
        while (dirty && !ended.aborted) {
          dirty = false;
          await write("update", read());
        }
      } catch {
        stream.abort();
        done.resolve();
      } finally {
        flushing = false;
      }
    }

    flush = () => void drain();

    let keepalive: NodeJS.Timeout | undefined;

    try {
      await write("snapshot", initial);

      if (ended.aborted) {
        return;
      }

      started = true;

      if (dirty) {
        await drain();
      }

      if (ended.aborted) {
        return;
      }

      keepalive = setInterval(() => {
        void stream.write(": keepalive\n\n").catch(() => done.resolve());
      }, KEEPALIVE_MS);
      stream.onAbort(done.resolve);
      ended.addEventListener("abort", () => done.resolve(), { once: true });

      await done.promise;
    } catch {
      stream.abort();
    } finally {
      clearInterval(keepalive);
      unsubscribe();
      onClose?.();
    }
  });
}
