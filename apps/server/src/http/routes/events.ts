import {
  jobListQuerySchema,
  type JobList,
  type JobListQuery,
  type JobsEvent,
} from "@openmill/core";
import { Hono } from "hono";
import { streamSSE, type SSEStreamingApi } from "hono/streaming";
import type { Mill } from "../../mill/index.ts";
import type { EventBus } from "../../sys/events.ts";
import { validate } from "../validate.ts";

const KEEPALIVE_MS = 15_000;

async function streamJobs(
  mill: Mill,
  events: EventBus,
  query: JobListQuery,
  snapshot: JobList,
  stream: SSEStreamingApi,
  ended: AbortSignal,
): Promise<void> {
  let sent = "";
  let dirty = false;
  let flushing = false;

  async function write(event: JobsEvent["event"], list: JobList): Promise<void> {
    const data = JSON.stringify(list);

    if (data !== sent) {
      sent = data;
      await stream.writeSSE({ event, data });
    }
  }

  async function flush(): Promise<void> {
    flushing = true;

    try {
      while (dirty && !ended.aborted) {
        dirty = false;
        await write("update", await mill.view(query));
      }
    } catch {
      stream.abort();
    } finally {
      flushing = false;
    }
  }

  await write("snapshot", snapshot);

  if (ended.aborted) {
    return;
  }

  const unsubscribe = events.subscribe(() => {
    dirty = true;

    if (!flushing) {
      void flush();
    }
  });
  const keepalive = setInterval(() => void stream.write(": keepalive\n\n"), KEEPALIVE_MS);
  const done = Promise.withResolvers<void>();

  stream.onAbort(done.resolve);
  ended.addEventListener("abort", () => done.resolve(), { once: true });

  try {
    await done.promise;
  } finally {
    clearInterval(keepalive);
    unsubscribe();
  }
}

export function eventRoutes(mill: Mill, events: EventBus, shutdown: AbortSignal) {
  return new Hono().get("/", validate("query", jobListQuerySchema), async (c) => {
    const query = c.req.valid("query");
    const snapshot = await mill.list(query);

    return streamSSE(c, (stream) =>
      streamJobs(
        mill,
        events,
        query,
        snapshot,
        stream,
        AbortSignal.any([shutdown, c.req.raw.signal]),
      ),
    );
  });
}
