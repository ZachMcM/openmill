import { Hono } from "hono";
import type { Mill } from "../../mill/index.ts";

export function systemRoutes(mill: Mill, version: string, onShutdown: () => void) {
  return new Hono()
    .get("/status", async (c) => c.json(await mill.status(version)))
    .post("/shutdown", (c) => {
      setImmediate(onShutdown);

      return c.json({ ok: true });
    });
}
