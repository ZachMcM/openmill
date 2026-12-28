import { Hono } from "hono";
import type { Mill } from "../mill/index.ts";
import type { Runners } from "../runner/types.ts";
import type { ConfigStore } from "../sys/config-store.ts";
import type { EventBus } from "../sys/events.ts";
import { configRoutes } from "./routes/config.ts";
import { eventRoutes } from "./routes/events.ts";
import { jobRoutes } from "./routes/jobs.ts";
import { promptRoutes } from "./routes/prompts.ts";
import { runnerRoutes } from "./routes/runner.ts";
import { systemRoutes } from "./routes/system.ts";
import { ApiError } from "./validate.ts";

export interface AppOptions {
  config: ConfigStore;
  runners: Runners;
  events: EventBus;
  version: string;
  shutdown: AbortSignal;
  onShutdown: () => void;
}

export function createApp(
  mill: Mill,
  { config, runners, events, version, shutdown, onShutdown }: AppOptions,
) {
  return new Hono()
    .onError((error, c) =>
      c.json({ error: error.message }, error instanceof ApiError ? error.status : 500),
    )
    .route("/", systemRoutes(mill, version, onShutdown))
    .route("/jobs", jobRoutes(mill))
    .route("/config", configRoutes(config))
    .route("/runner", runnerRoutes(config, runners))
    .route("/prompts", promptRoutes(config))
    .route("/events", eventRoutes(mill, events, shutdown));
}

export type AppType = ReturnType<typeof createApp>;
