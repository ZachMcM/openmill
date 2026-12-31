import {
  addBatchRequestSchema,
  addRequestSchema,
  adoptRequestSchema,
  inputRequestSchema,
  jobListQuerySchema,
  jobQuerySchema,
  pruneRequestSchema,
  suggestIdSchema,
} from "@openmill/core";
import { Hono } from "hono";
import type { Mill } from "../../mill/index.ts";
import { validate } from "../validate.ts";

export function jobRoutes(mill: Mill) {
  return new Hono()
    .post("/", validate("json", addRequestSchema), async (c) =>
      c.json(await mill.add(c.req.valid("json"))),
    )
    .post("/batch", validate("json", addBatchRequestSchema), async (c) =>
      c.json(await mill.addBatch(c.req.valid("json"))),
    )
    .post("/adopt", validate("json", adoptRequestSchema), async (c) =>
      c.json(await mill.adopt(c.req.valid("json"))),
    )
    .post("/needs-input", validate("json", inputRequestSchema), async (c) =>
      c.json(await mill.requestInput(c.req.valid("json"))),
    )
    .post("/suggest-id", validate("json", suggestIdSchema), async (c) =>
      c.json({ id: await mill.suggestId(c.req.valid("json")) }),
    )
    .post("/prune", validate("json", pruneRequestSchema), async (c) =>
      c.json(await mill.prune(c.req.valid("json"))),
    )
    .get("/", validate("query", jobListQuerySchema), async (c) =>
      c.json(await mill.list(c.req.valid("query"))),
    )
    .get("/:id", validate("query", jobQuerySchema), async (c) => {
      const job = await mill.resolve(c.req.param("id"), c.req.valid("query").repo);

      return c.json(mill.show(job));
    })
    .post("/:id/open", validate("query", jobQuerySchema), async (c) => {
      const job = await mill.resolve(c.req.param("id"), c.req.valid("query").repo);

      return c.json(await mill.open(job));
    })
    .post("/:id/cancel", validate("query", jobQuerySchema), async (c) => {
      const job = await mill.resolve(c.req.param("id"), c.req.valid("query").repo);

      return c.json(await mill.cancel(job));
    })
    .post("/:id/ack", validate("query", jobQuerySchema), async (c) => {
      const job = await mill.resolve(c.req.param("id"), c.req.valid("query").repo);

      return c.json({ state: await mill.acknowledge(job) });
    })
    .post("/:id/requeue", validate("query", jobQuerySchema), async (c) => {
      const job = await mill.resolve(c.req.param("id"), c.req.valid("query").repo);

      return c.json({ state: await mill.requeue(job) });
    });
}
