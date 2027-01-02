import {
  addBatchRequestSchema,
  addRequestSchema,
  adoptRequestSchema,
  attachQuerySchema,
  handoffRequestSchema,
  jobListQuerySchema,
  jobQuerySchema,
  needsInputRequestSchema,
  pruneRequestSchema,
  suggestIdSchema,
} from "@openmill/core";
import { validate } from "@openmill/server/client";
import { Hono } from "hono";
import type { Mill } from "../../mill/index.ts";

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
    .post("/suggest-id", validate("json", suggestIdSchema), async (c) =>
      c.json({ id: await mill.suggestId(c.req.valid("json")) }),
    )
    .post("/needs-input", validate("json", needsInputRequestSchema), async (c) =>
      c.json(await mill.requestInput(c.req.valid("json"))),
    )
    .post("/prune", validate("json", pruneRequestSchema), async (c) =>
      c.json(await mill.prune(c.req.valid("json"))),
    )
    .get("/", validate("query", jobListQuerySchema), async (c) =>
      c.json(await mill.list(c.req.valid("query"))),
    )
    .get("/:id", validate("query", jobQuerySchema), async (c) =>
      c.json(await mill.show(c.req.param("id"), c.req.valid("query"))),
    )
    .get("/:id/attach", validate("query", attachQuerySchema), async (c) =>
      c.json(await mill.attach(c.req.param("id"), c.req.valid("query"))),
    )
    .post("/:id/cancel", validate("query", jobQuerySchema), async (c) =>
      c.json(await mill.cancel(c.req.param("id"), c.req.valid("query"))),
    )
    .post("/:id/requeue", validate("query", jobQuerySchema), async (c) =>
      c.json(await mill.requeue(c.req.param("id"), c.req.valid("query"))),
    )
    .post(
      "/:id/handoff",
      validate("query", jobQuerySchema),
      validate("json", handoffRequestSchema),
      async (c) =>
        c.json(await mill.handoff(c.req.param("id"), c.req.valid("json"), c.req.valid("query"))),
    );
}
