import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import type { EventBus } from "../sys/events.ts";
import { StateApiError } from "./errors.ts";
import { eventRoutes } from "./routes/events.ts";
import { jobRoutes } from "./routes/jobs.ts";
import { systemRoutes } from "./routes/system.ts";
import { workerRoutes } from "./routes/worker.ts";
import type { StateStore } from "./store.ts";

export interface StateAppOptions {
  events: EventBus;
  version: string;
  shutdown: AbortSignal;
  onShutdown: () => void;
}

export function createStateApp(
  store: StateStore,
  { events, version, shutdown, onShutdown }: StateAppOptions,
) {
  return new Hono()
    .onError((error, c) => {
      if (error instanceof StateApiError) {
        return c.json({ error: error.message }, error.status);
      }

      if (error instanceof HTTPException) {
        return c.json({ error: error.message }, error.status);
      }

      return c.json({ error: error.message }, 500);
    })
    .route("/", systemRoutes(store, version, onShutdown))
    .route("/jobs", jobRoutes(store))
    .route("/events", eventRoutes(store, events, shutdown))
    .route("/worker", workerRoutes(store, events, shutdown));
}

export type StateAppType = ReturnType<typeof createStateApp>;
