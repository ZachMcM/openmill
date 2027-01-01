import { Hono } from "hono";
import type { StateStore } from "../store.ts";

export function systemRoutes(store: StateStore, version: string, onShutdown: () => void) {
  return new Hono()
    .get("/status", (c) => c.json(store.status(version)))
    .post("/shutdown", (c) => {
      setImmediate(onShutdown);

      return c.json({ ok: true });
    });
}
