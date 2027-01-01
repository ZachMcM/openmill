import { stateJobListQuerySchema } from "@openmill/core";
import { Hono } from "hono";
import type { EventBus } from "../../sys/events.ts";
import { validate } from "../../http/validate.ts";
import type { StateStore } from "../store.ts";
import { respondSnapshotStream } from "./sse.ts";

export function eventRoutes(store: StateStore, events: EventBus, shutdown: AbortSignal) {
  return new Hono().get("/", validate("query", stateJobListQuerySchema), (c) => {
    const query = c.req.valid("query");

    return respondSnapshotStream(c, {
      events,
      shutdown,
      read: () => store.view(query),
    });
  });
}
