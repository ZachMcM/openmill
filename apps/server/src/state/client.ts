import { hc } from "hono/client";
import type {
  JobsEvent,
  StateAddBatchRequest,
  StateAddRequest,
  StateAdoptRequest,
  StateCreateRunRequest,
  StateJobListQuery,
  StateJobQuery,
  StatePatchJobRequest,
  StatePatchRunRequest,
  StatePruneRequest,
  StateSaveObservationRequest,
  StateSuggestIdRequest,
  WorkerStateEvent,
} from "@openmill/core";
import {
  snapshotMessageHandler,
  socketFetch,
  streamFetchSse,
  streamSocketSse,
  unwrapResponse,
  type SseStreamOptions,
} from "../http/transport.ts";
import type { StateAppType } from "./app.ts";

export type StateClientOptions = { socketPath: string } | { app: StateAppType };

export interface JobsStreamOptions {
  signal: AbortSignal;
  onEvent: (event: JobsEvent) => void;
}

export interface WorkerStreamOptions {
  signal: AbortSignal;
  onEvent: (event: WorkerStateEvent) => void;
}

export interface WorkerEventsQuery {
  workerId: string;
  workerName: string;
}

type SseTransport = (url: URL, options: SseStreamOptions) => Promise<void>;

function jobRequest(id: string, selector?: string | StateJobQuery) {
  const query: StateJobQuery =
    typeof selector === "string" ? { repoId: selector } : (selector ?? {});

  return { param: { id }, query };
}

function createTransport(options: StateClientOptions): {
  fetch: typeof fetch;
  stream: SseTransport;
} {
  if ("socketPath" in options) {
    return {
      fetch: socketFetch(options.socketPath),
      stream: (url, streamOptions) => streamSocketSse(options.socketPath, url, streamOptions),
    };
  }

  return {
    fetch: (input, init) => Promise.resolve(options.app.fetch(new Request(input, init))),
    stream: (url, streamOptions) =>
      streamFetchSse((request) => options.app.fetch(request), url, streamOptions),
  };
}

export function createStateClient(options: StateClientOptions) {
  const transport = createTransport(options);
  const api = hc<StateAppType>("http://openmill", { fetch: transport.fetch });

  return {
    status: () => unwrapResponse(api.status.$get()),
    shutdown: () => unwrapResponse(api.shutdown.$post()),
    jobs: {
      list: (query: StateJobListQuery = {}) => unwrapResponse(api.jobs.$get({ query })),
      get: (id: string, selector?: string | StateJobQuery) =>
        unwrapResponse(api.jobs[":id"].$get(jobRequest(id, selector))),
      add: (json: StateAddRequest) => unwrapResponse(api.jobs.$post({ json })),
      addBatch: (json: StateAddBatchRequest) => unwrapResponse(api.jobs.batch.$post({ json })),
      adopt: (json: StateAdoptRequest) => unwrapResponse(api.jobs.adopt.$post({ json })),
      suggestId: (json: StateSuggestIdRequest) =>
        unwrapResponse(api.jobs["suggest-id"].$post({ json })),
      cancel: (id: string, selector?: string | StateJobQuery) =>
        unwrapResponse(api.jobs[":id"].cancel.$post(jobRequest(id, selector))),
      requeue: (id: string, selector?: string | StateJobQuery) =>
        unwrapResponse(api.jobs[":id"].requeue.$post(jobRequest(id, selector))),
      prune: (json: StatePruneRequest = {}) => unwrapResponse(api.jobs.prune.$post({ json })),
    },
    events: {
      stream: (query: StateJobListQuery, { signal, onEvent }: JobsStreamOptions) =>
        transport.stream(api.events.$url({ query }), {
          signal,
          onMessage: snapshotMessageHandler<JobsEvent["data"]>(onEvent),
        }),
    },
    worker: {
      state: (workerId: string) => unwrapResponse(api.worker.state.$get({ query: { workerId } })),
      events: (query: WorkerEventsQuery, { signal, onEvent }: WorkerStreamOptions) =>
        transport.stream(api.worker.events.$url({ query }), {
          signal,
          onMessage: snapshotMessageHandler<WorkerStateEvent["data"]>(onEvent),
        }),
      claimLaunch: (jobKey: number, workerId: string) =>
        unwrapResponse(
          api.worker.jobs[":key"].launch.$post({
            param: { key: String(jobKey) },
            json: { workerId },
          }),
        ),
      patchJob: (jobKey: number, json: StatePatchJobRequest) =>
        unwrapResponse(api.worker.jobs[":key"].$patch({ param: { key: String(jobKey) }, json })),
      createRun: (jobKey: number, json: StateCreateRunRequest) =>
        unwrapResponse(
          api.worker.jobs[":key"].runs.$post({ param: { key: String(jobKey) }, json }),
        ),
      patchRun: (runId: number, json: StatePatchRunRequest) =>
        unwrapResponse(api.worker.runs[":id"].$patch({ param: { id: String(runId) }, json })),
      saveObservation: (jobKey: number, json: StateSaveObservationRequest) =>
        unwrapResponse(
          api.worker.jobs[":key"].observation.$put({ param: { key: String(jobKey) }, json }),
        ),
      deleteJob: (jobKey: number, workerId: string) =>
        unwrapResponse(
          api.worker.jobs[":key"].$delete({ param: { key: String(jobKey) }, query: { workerId } }),
        ),
    },
  };
}

export type StateClient = ReturnType<typeof createStateClient>;
