import {
  claimLaunchRequestSchema,
  stateCreateRunSchema,
  statePatchJobSchema,
  statePatchRunSchema,
  stateSaveObservationSchema,
  workerEventsQuerySchema,
  workerStateQuerySchema,
} from "@openmill/core";
import { Hono } from "hono";
import { z } from "zod";
import type { EventBus } from "../../sys/events.ts";
import { validate } from "../errors.ts";
import type { StateStore } from "../store.ts";
import { respondSnapshotStream } from "./sse.ts";

const positiveInt = z.string().regex(/^[1-9]\d*$/, "must be a positive integer");
const jobKeyParamSchema = z.object({ key: positiveInt });
const runIdParamSchema = z.object({ id: positiveInt });

export function workerRoutes(store: StateStore, events: EventBus, shutdown: AbortSignal) {
  return new Hono()
    .get("/events", validate("query", workerEventsQuerySchema), (c) => {
      const { workerId, workerName } = c.req.valid("query");
      const disconnect = store.presence.connect(workerId, workerName);

      return respondSnapshotStream(c, {
        events,
        shutdown,
        read: () => store.workerSnapshot(workerId),
        onClose: disconnect,
      });
    })
    .get("/state", validate("query", workerStateQuerySchema), (c) =>
      c.json(store.workerSnapshot(c.req.valid("query").workerId)),
    )
    .post(
      "/jobs/:key/launch",
      validate("param", jobKeyParamSchema),
      validate("json", claimLaunchRequestSchema),
      (c) => {
        const key = Number(c.req.valid("param").key);
        const { workerId } = c.req.valid("json");

        return c.json(store.claimLaunch(key, workerId));
      },
    )
    .patch(
      "/jobs/:key",
      validate("param", jobKeyParamSchema),
      validate("json", statePatchJobSchema),
      (c) => {
        const key = Number(c.req.valid("param").key);

        return c.json({ job: store.patchJob(key, c.req.valid("json")) });
      },
    )
    .post(
      "/jobs/:key/runs",
      validate("param", jobKeyParamSchema),
      validate("json", stateCreateRunSchema),
      (c) => {
        const key = Number(c.req.valid("param").key);

        return c.json({ run: store.createRun(key, c.req.valid("json")) });
      },
    )
    .patch(
      "/runs/:id",
      validate("param", runIdParamSchema),
      validate("json", statePatchRunSchema),
      (c) => {
        const id = Number(c.req.valid("param").id);

        return c.json({ run: store.patchRun(id, c.req.valid("json")) });
      },
    )
    .put(
      "/jobs/:key/observation",
      validate("param", jobKeyParamSchema),
      validate("json", stateSaveObservationSchema),
      (c) => {
        const key = Number(c.req.valid("param").key);

        return c.json(store.saveObservation(key, c.req.valid("json")));
      },
    )
    .delete(
      "/jobs/:key",
      validate("param", jobKeyParamSchema),
      validate("query", workerStateQuerySchema),
      (c) => {
        const key = Number(c.req.valid("param").key);
        const { workerId } = c.req.valid("query");

        return c.json(store.deleteJob(key, workerId));
      },
    );
}
