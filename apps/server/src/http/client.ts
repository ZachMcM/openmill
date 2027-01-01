import { hc } from "hono/client";
import type {
  AddBatchRequest,
  AddRequest,
  AdoptRequest,
  HandoffRequest,
  JobListQuery,
  JobQuery,
  JobSelector,
  JobsEvent,
  NeedsInputRequest,
  PruneRequest,
} from "@openmill/core";
import type { AppType } from "./app.ts";
import {
  ApiClientError,
  snapshotMessageHandler,
  socketFetch,
  streamSocketSse,
  unwrapResponse,
} from "./transport.ts";

export { ApiClientError };
export { createStateClient, type StateClient } from "../state/client.ts";

interface StreamOptions {
  signal: AbortSignal;
  onEvent: (event: JobsEvent) => void;
}

function streamEvents(
  socketPath: string,
  url: URL,
  { signal, onEvent }: StreamOptions,
): Promise<void> {
  return streamSocketSse(socketPath, url, {
    signal,
    onMessage: snapshotMessageHandler<JobsEvent["data"]>(onEvent),
  });
}

function jobRequest(id: string, selector?: JobSelector) {
  const query: JobQuery = typeof selector === "string" ? { repo: selector } : (selector ?? {});

  return { param: { id }, query };
}

export function createClient(socketPath: string) {
  const api = hc<AppType>("http://openmill", { fetch: socketFetch(socketPath) });

  return {
    status: () => unwrapResponse(api.status.$get()),
    shutdown: () => unwrapResponse(api.shutdown.$post()),
    server: {
      shutdown: () => unwrapResponse(api.server.shutdown.$post()),
    },
    jobs: {
      list: (query: JobListQuery = {}) => unwrapResponse(api.jobs.$get({ query })),
      add: (json: AddRequest) => unwrapResponse(api.jobs.$post({ json })),
      addBatch: (json: AddBatchRequest) => unwrapResponse(api.jobs.batch.$post({ json })),
      adopt: (json: AdoptRequest) => unwrapResponse(api.jobs.adopt.$post({ json })),
      suggestId: (json: Pick<AddRequest, "repo" | "target">) =>
        unwrapResponse(api.jobs["suggest-id"].$post({ json })),
      needsInput: (json: NeedsInputRequest) =>
        unwrapResponse(api.jobs["needs-input"].$post({ json })),
      get: (id: string, selector?: JobSelector) =>
        unwrapResponse(api.jobs[":id"].$get(jobRequest(id, selector))),
      cancel: (id: string, selector?: JobSelector) =>
        unwrapResponse(api.jobs[":id"].cancel.$post(jobRequest(id, selector))),
      requeue: (id: string, selector?: JobSelector) =>
        unwrapResponse(api.jobs[":id"].requeue.$post(jobRequest(id, selector))),
      handoff: (id: string, selector: JobSelector | undefined, json: HandoffRequest) =>
        unwrapResponse(api.jobs[":id"].handoff.$post({ ...jobRequest(id, selector), json })),
      prune: (json: PruneRequest) => unwrapResponse(api.jobs.prune.$post({ json })),
    },
    events: {
      stream: (query: JobListQuery, options: StreamOptions) =>
        streamEvents(socketPath, api.events.$url({ query }), options),
    },
  };
}

export type Client = ReturnType<typeof createClient>;
