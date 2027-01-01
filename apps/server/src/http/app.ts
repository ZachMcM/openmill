import { Hono } from "hono";
import type { Mill } from "../mill/index.ts";
import type { EventBus } from "../sys/events.ts";
import { eventRoutes } from "./routes/events.ts";
import { jobRoutes } from "./routes/jobs.ts";
import { systemRoutes } from "./routes/system.ts";
import { ApiError } from "./validate.ts";

export interface AppOptions {
  events: EventBus;
  version: string;
  shutdown: AbortSignal;
  onShutdown: () => void;
}

export function createApp(mill: Mill, { events, version, shutdown, onShutdown }: AppOptions) {
  return new Hono()
    .onError((error, c) =>
      c.json({ error: error.message }, error instanceof ApiError ? error.status : 500),
    )
    .route("/", systemRoutes(mill, version, onShutdown))
    .route("/jobs", jobRoutes(mill))
    .route("/events", eventRoutes(mill, events, shutdown));
}

export type AppType = ReturnType<typeof createApp>;
