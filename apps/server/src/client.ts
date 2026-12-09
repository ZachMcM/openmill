import { request } from "node:http";
import { hc } from "hono/client";
import type { JobListQuery } from "./api.ts";
import type { AppType } from "./app.ts";
import { createSseParser, type JobsEvent } from "./events.ts";

export type { JobListQuery } from "./api.ts";
export type { JobList, JobsEvent } from "./events.ts";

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

export function createClient(socketPath: string) {
  return hc<AppType>("http://openmill", { fetch: socketFetch(socketPath) });
}

export type Client = ReturnType<typeof createClient>;

export function streamEvents(
  socketPath: string,
  query: JobListQuery,
  { signal, onEvent }: { signal: AbortSignal; onEvent: (event: JobsEvent) => void },
): Promise<void> {
  const url = createClient(socketPath).events.$url({ query });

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
          res.on("end", () => reject(new Error(errorMessage(body))));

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

function errorMessage(body: string): string {
  try {
    const { error } = JSON.parse(body) as { error?: unknown };

    return typeof error === "string" ? error : "request failed";
  } catch {
    return "request failed";
  }
}
