import { request } from "node:http";
import { createSseParser, type SseMessage } from "./sse.ts";

const STATUS_PROBE_TIMEOUT_MS = 2_000;

export class ApiClientError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

type Body<R> = R extends { json(): Promise<infer T> } ? T : never;

export async function unwrapResponse<
  R extends { ok: boolean; status: number; json(): Promise<unknown>; text(): Promise<string> },
>(response: Promise<R>): Promise<Exclude<Body<R>, { error: string }>> {
  const res = await response;

  if (!res.ok) {
    throw new ApiClientError(res.status, errorMessage(await res.text()));
  }

  return (await res.json()) as Exclude<Body<R>, { error: string }>;
}

export function errorMessage(body: string): string {
  try {
    const { error } = JSON.parse(body) as { error?: unknown };

    return typeof error === "string" ? error : "request failed";
  } catch {
    return "request failed";
  }
}

export function isConnectionError(error: unknown): boolean {
  const { code, syscall } = error as NodeJS.ErrnoException;

  return syscall === "connect" || code === "ECONNRESET" || code === "EPIPE";
}

export function socketFetch(socketPath: string): typeof fetch {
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
          agent: false,
          signal: req.signal,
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

export async function probeStatus(
  socketPath: string,
): Promise<Record<string, unknown> | undefined> {
  try {
    const response = await socketFetch(socketPath)("http://openmill/status", {
      signal: AbortSignal.timeout(STATUS_PROBE_TIMEOUT_MS),
    });

    if (!response.ok) {
      return undefined;
    }

    const body: unknown = await response.json();

    return typeof body === "object" && body !== null
      ? (body as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

export interface SseStreamOptions {
  signal: AbortSignal;
  onMessage: (message: SseMessage) => void;
}

export function snapshotMessageHandler<T>(
  onEvent: (event: { event: "snapshot" | "update"; data: T }) => void,
): (message: SseMessage) => void {
  return ({ event, data }) => {
    if (event === "snapshot" || event === "update") {
      onEvent({ event, data: JSON.parse(data) as T });
    }
  };
}

export function streamSocketSse(
  socketPath: string,
  url: URL,
  { signal, onMessage }: SseStreamOptions,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const fail = (error: Error) => (signal.aborted ? resolve() : reject(error));
    const parse = createSseParser(onMessage);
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

export async function streamFetchSse(
  fetchFn: (request: Request) => Response | Promise<Response>,
  url: URL,
  { signal, onMessage }: SseStreamOptions,
): Promise<void> {
  if (signal.aborted) {
    return;
  }

  let response: Response;

  try {
    response = await fetchFn(new Request(url, { method: "GET", signal }));
  } catch (error) {
    if (signal.aborted) {
      return;
    }

    throw error;
  }

  if (!response.ok) {
    throw new ApiClientError(response.status, errorMessage(await response.text()));
  }

  const body = response.body;

  if (!body) {
    return;
  }

  const reader = body.getReader();
  const decoder = new TextDecoder();
  const parse = createSseParser(onMessage);
  const cancelReader = () => {
    void reader.cancel().catch(() => {});
  };

  signal.addEventListener("abort", cancelReader, { once: true });

  try {
    while (!signal.aborted) {
      const { done, value } = await reader.read();

      if (done) {
        break;
      }

      parse(decoder.decode(value, { stream: true }));
    }

    const tail = decoder.decode();

    if (tail) {
      parse(tail);
    }
  } catch (error) {
    if (!signal.aborted) {
      throw error;
    }
  } finally {
    signal.removeEventListener("abort", cancelReader);
    reader.releaseLock();
  }
}
