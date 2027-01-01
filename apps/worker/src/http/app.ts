import { Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { ApiClientError, isConnectionError } from "@openmill/server/client";
import type { Mill } from "../mill/index.ts";
import { eventRoutes } from "./routes/events.ts";
import { jobRoutes } from "./routes/jobs.ts";
import { systemRoutes } from "./routes/system.ts";
import { ApiError } from "./errors.ts";

export interface AppOptions {
  version: string;
  shutdown: AbortSignal;
  onShutdown: () => void;
  // Why the state server can't be reached right now, if it can't.
  unavailableReason?: () => string | undefined;
}

export function createApp(
  mill: Mill,
  { version, shutdown, onShutdown, unavailableReason = () => undefined }: AppOptions,
) {
  return new Hono()
    .onError((error, c) => {
      if (error instanceof ApiError) {
        return c.json({ error: error.message }, error.status);
      }

      if (error instanceof ApiClientError) {
        return c.json({ error: error.message }, error.status as ContentfulStatusCode);
      }

      const unavailable = isConnectionError(error) ? unavailableReason() : undefined;

      if (unavailable) {
        return c.json({ error: unavailable }, 503);
      }

      return c.json({ error: error.message }, 500);
    })
    .route("/", systemRoutes(mill, version, onShutdown))
    .route("/jobs", jobRoutes(mill))
    .route("/events", eventRoutes(mill, shutdown));
}

export type AppType = ReturnType<typeof createApp>;
