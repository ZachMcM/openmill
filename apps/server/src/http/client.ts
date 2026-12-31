import { request } from "node:http";
import { hc } from "hono/client";
import type {
  AddBatchRequest,
  AddRequest,
  AdoptRequest,
  InputRequest,
  JobListQuery,
  JobsEvent,
  PromptKind,
  PruneRequest,
  RunnerSetRequest,
} from "@openmill/core";
import type { AppType } from "./app.ts";
import { createSseParser } from "./sse.ts";

export class ApiClientError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

type Body<R> = R extends { json(): Promise<infer T> } ? T : never;

async function unwrap<
  R extends { ok: boolean; status: number; json(): Promise<unknown>; text(): Promise<string> },
>(response: Promise<R>): Promise<Exclude<Body<R>, { error: string }>> {
  const res = await response;

  if (!res.ok) {
    throw new ApiClientError(res.status, errorMessage(await res.text()));
  }

  return (await res.json()) as Exclude<Body<R>, { error: string }>;
}

function errorMessage(body: string): string {
  try {
    const { error } = JSON.parse(body) as { error?: unknown };

    return typeof error === "string" ? error : "request failed";
  } catch {
    return "request failed";
  }
}

function socketFetch(socketPath: string): typeof fetch {
  return async (input, init) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    const payload = req.body ? Buffer.from(await req.arrayBuffer()) : undefined;

    return new Promise<Response>((resolve, reject) => {
      const outgoing = request(
        {
          socketPath,
          method: req.method,
          path: `${url.pathname}${url.search}`,
          headers: Object.fromEntries(req.headers),
        },
        (res) => {
          const chunks: Buffer[] = [];

          res.on("data", (chunk: Buffer) => chunks.push(chunk));
          res.on("end", () => {
            const headers = new Headers();

            for (const [name, value] of Object.entries(res.headers)) {
              if (value !== undefined) {
                headers.set(name, Array.isArray(value) ? value.join(", ") : value);
              }
            }

            resolve(
              new Response(Buffer.concat(chunks), { status: res.statusCode ?? 500, headers }),
            );
          });
          res.on("error", reject);
        },
      );

      outgoing.on("error", reject);
      outgoing.end(payload);
    });
  };
}

interface StreamOptions {
  signal: AbortSignal;
  onEvent: (event: JobsEvent) => void;
}

function streamEvents(
  socketPath: string,
  url: URL,
  { signal, onEvent }: StreamOptions,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const fail = (error: Error) => (signal.aborted ? resolve() : reject(error));
    const parse = createSseParser(({ event, data }) => {
      if (event === "snapshot" || event === "update") {
        onEvent({ event, data: JSON.parse(data) as JobsEvent["data"] });
      }
    });
    const outgoing = request(
      { socketPath, method: "GET", path: `${url.pathname}${url.search}`, agent: false, signal },
      (res) => {
        res.setEncoding("utf8");

        if (res.statusCode !== 200) {
          let body = "";

          res.on("data", (chunk: string) => (body += chunk));
          res.on("end", () =>
            reject(new ApiClientError(res.statusCode ?? 500, errorMessage(body))),
          );

          return;
        }

        res.on("data", parse);
        res.on("error", fail);
        res.on("close", resolve);
      },
    );

    outgoing.on("error", fail);
    outgoing.end();
  });
}

function jobRequest(id: string, repo?: string) {
  return { param: { id }, query: { repo } };
}

export function createClient(socketPath: string) {
  const api = hc<AppType>("http://openmill", { fetch: socketFetch(socketPath) });

  return {
    status: () => unwrap(api.status.$get()),
    shutdown: () => unwrap(api.shutdown.$post()),
    jobs: {
      list: (query: JobListQuery = {}) => unwrap(api.jobs.$get({ query })),
      add: (json: AddRequest) => unwrap(api.jobs.$post({ json })),
      addBatch: (json: AddBatchRequest) => unwrap(api.jobs.batch.$post({ json })),
      adopt: (json: AdoptRequest) => unwrap(api.jobs.adopt.$post({ json })),
      suggestId: (json: Pick<AddRequest, "repo" | "target">) =>
        unwrap(api.jobs["suggest-id"].$post({ json })),
      get: (id: string, repo?: string) => unwrap(api.jobs[":id"].$get(jobRequest(id, repo))),
      open: (id: string, repo?: string) => unwrap(api.jobs[":id"].open.$post(jobRequest(id, repo))),
      cancel: (id: string, repo?: string) =>
        unwrap(api.jobs[":id"].cancel.$post(jobRequest(id, repo))),
      needsInput: (json: InputRequest) => unwrap(api.jobs["needs-input"].$post({ json })),
      ack: (id: string, repo?: string) => unwrap(api.jobs[":id"].ack.$post(jobRequest(id, repo))),
      requeue: (id: string, repo?: string) =>
        unwrap(api.jobs[":id"].requeue.$post(jobRequest(id, repo))),
      prune: (json: PruneRequest) => unwrap(api.jobs.prune.$post({ json })),
    },
    config: {
      get: (repo?: string) => unwrap(api.config.$get({ query: { repo } })),
      set: (key: string, value: string | null, repo?: string) =>
        unwrap(api.config[":key"].$put({ param: { key }, query: { repo }, json: { value } })),
      unset: (key: string, repo?: string) =>
        unwrap(api.config[":key"].$delete({ param: { key }, query: { repo } })),
    },
    runner: {
      set: (json: RunnerSetRequest) => unwrap(api.runner.$put({ json })),
    },
    prompts: {
      get: (kind: PromptKind, repo?: string) =>
        unwrap(api.prompts[":kind"].$get({ param: { kind }, query: { repo } })),
      set: (kind: PromptKind, value: string, repo?: string) =>
        unwrap(api.prompts[":kind"].$put({ param: { kind }, query: { repo }, json: { value } })),
      unset: (kind: PromptKind, repo?: string) =>
        unwrap(api.prompts[":kind"].$delete({ param: { kind }, query: { repo } })),
    },
    events: {
      stream: (query: JobListQuery, options: StreamOptions) =>
        streamEvents(socketPath, api.events.$url({ query }), options),
    },
  };
}

export type Client = ReturnType<typeof createClient>;
export type ServerStatus = Awaited<ReturnType<Client["status"]>>;
