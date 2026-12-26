import { Hono } from "hono";
import type { Mill } from "../mill/index.ts";
import { configRoutes } from "./routes/config.ts";
import { eventRoutes } from "./routes/events.ts";
import { jobRoutes } from "./routes/jobs.ts";
import { promptRoutes } from "./routes/prompts.ts";
import { runnerRoutes } from "./routes/runner.ts";
import { systemRoutes } from "./routes/system.ts";
import { ApiError } from "./validate.ts";

export interface AppOptions {
  version: string;
  shutdown: AbortSignal;
  onShutdown: () => void;
}

export function createApp(mill: Mill, { version, shutdown, onShutdown }: AppOptions) {
  return new Hono()
    .onError((error, c) =>
      c.json({ error: error.message }, error instanceof ApiError ? error.status : 500),
    )
    .route("/", systemRoutes(mill, version, onShutdown))
    .route("/jobs", jobRoutes(mill))
    .route("/config", configRoutes(mill))
    .route("/runner", runnerRoutes(mill))
    .route("/prompts", promptRoutes(mill))
    .route("/events", eventRoutes(mill, shutdown));
}

export type AppType = ReturnType<typeof createApp>;
