import { jobListQuerySchema, type StateJobListQuery } from "@openmill/core";
import { validate } from "@openmill/server/client";
import { Hono } from "hono";
import { streamSSE, type SSEStreamingApi } from "hono/streaming";
import type { Mill } from "../../mill/index.ts";

const KEEPALIVE_MS = 15_000;

async function proxyJobsStream(
  mill: Mill,
  query: StateJobListQuery,
  stream: SSEStreamingApi,
  requestEnded: AbortSignal,
): Promise<void> {
  const localAbort = new AbortController();
  const ended = AbortSignal.any([requestEnded, localAbort.signal]);
  let writes = Promise.resolve();

  stream.onAbort(() => localAbort.abort());

  const keepalive = setInterval(() => {
    void stream.write(": keepalive\n\n").catch(() => localAbort.abort());
  }, KEEPALIVE_MS);

  try {
    await mill.streamEvents(query, {
      signal: ended,
      onEvent: ({ event, data }) => {
        if (ended.aborted) {
          return;
        }

        const serialized = JSON.stringify(data);

        writes = writes
          .then(() => {
            if (!ended.aborted) {
              return stream.writeSSE({ event, data: serialized });
            }
          })
          .catch(() => {
            localAbort.abort();
          });
      },
    });
    await writes;
  } catch {
    stream.abort();
  } finally {
    clearInterval(keepalive);
    localAbort.abort();
  }
}

export function eventRoutes(mill: Mill, shutdown: AbortSignal) {
  return new Hono().get("/", validate("query", jobListQuerySchema), async (c) => {
    const query = await mill.resolveListQuery(c.req.valid("query"));

    return streamSSE(c, (stream) =>
      proxyJobsStream(mill, query, stream, AbortSignal.any([shutdown, c.req.raw.signal])),
    );
  });
}
