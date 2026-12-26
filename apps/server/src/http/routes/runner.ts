import { runnerSetSchema } from "@openmill/core";
import { Hono } from "hono";
import type { Mill } from "../../mill/index.ts";
import { validate } from "../validate.ts";

export function runnerRoutes(mill: Mill) {
  return new Hono().put("/", validate("json", runnerSetSchema), async (c) =>
    c.json(await mill.setRunner(c.req.valid("json"))),
  );
}
