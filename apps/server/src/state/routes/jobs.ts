import {
  stateAddBatchRequestSchema,
  stateAddRequestSchema,
  stateAdoptRequestSchema,
  stateJobListQuerySchema,
  stateJobQuerySchema,
  statePruneRequestSchema,
  stateSuggestIdSchema,
} from "@openmill/core";
import { Hono } from "hono";
import { validate } from "../errors.ts";
import type { StateStore } from "../store.ts";

export function jobRoutes(store: StateStore) {
  return new Hono()
    .post("/", validate("json", stateAddRequestSchema), (c) =>
      c.json(store.add(c.req.valid("json"))),
    )
    .post("/batch", validate("json", stateAddBatchRequestSchema), (c) =>
      c.json(store.addBatch(c.req.valid("json"))),
    )
    .post("/adopt", validate("json", stateAdoptRequestSchema), (c) =>
      c.json(store.adopt(c.req.valid("json"))),
    )
    .post("/suggest-id", validate("json", stateSuggestIdSchema), (c) =>
      c.json({ id: store.suggestId(c.req.valid("json")) }),
    )
    .post("/prune", validate("json", statePruneRequestSchema), (c) =>
      c.json(store.prune(c.req.valid("json"))),
    )
    .get("/", validate("query", stateJobListQuerySchema), (c) =>
      c.json(store.list(c.req.valid("query"))),
    )
    .get("/:id", validate("query", stateJobQuerySchema), (c) => {
      const job = store.resolve(c.req.param("id"), c.req.valid("query").repoId);

      return c.json(store.show(job));
    })
    .post("/:id/cancel", validate("query", stateJobQuerySchema), (c) => {
      const job = store.resolve(c.req.param("id"), c.req.valid("query").repoId);

      return c.json(store.cancel(job));
    })
    .post("/:id/requeue", validate("query", stateJobQuerySchema), (c) => {
      const job = store.resolve(c.req.param("id"), c.req.valid("query").repoId);

      return c.json({ state: store.requeue(job) });
    });
}
