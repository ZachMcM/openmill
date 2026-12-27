import { runnerSetSchema } from "@openmill/core";
import { Hono } from "hono";
import { runnerFor } from "../../mill/context.ts";
import type { Runners } from "../../runner/types.ts";
import type { ConfigStore } from "../../sys/config-store.ts";
import { ApiError, validate } from "../validate.ts";

export function runnerRoutes(config: ConfigStore, runners: Runners) {
  return new Hono().put("/", validate("json", runnerSetSchema), async (c) => {
    const { allowMissing, ...choice } = c.req.valid("json");

    if (!allowMissing) {
      const ready = await runnerFor({ runners }, choice).ready();

      if (!ready.ok) {
        throw new ApiError(
          409,
          `the openmill server can't use this runner: ${ready.reason}. If you just installed it, run openmill server stop and try again.`,
        );
      }
    }

    return c.json({ config: await config.setSetup(choice) });
  });
}
