import {
  isConfigKey,
  isRepoConfigKey,
  parseConfigValue,
  parseRepoConfigValue,
  type ParsedValue,
} from "@openmill/core";
import { Hono } from "hono";
import { streamSSE, type SSEStreamingApi } from "hono/streaming";
import { validator } from "hono/validator";
import type { z } from "zod";
import {
  addRequestSchema,
  configQuerySchema,
  configSetSchema,
  hookRequestSchema,
  jobListQuerySchema,
  jobQuerySchema,
  type JobListQuery,
  promptParamSchema,
  promptSetSchema,
} from "./api.ts";
import { ApiError } from "./errors.ts";
import type { JobList, JobsEvent } from "./events.ts";
import type { Mill } from "./mill.ts";

function issues(error: z.ZodError): string {
  return error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ");
}

function validate<Target extends "json" | "query" | "param", T extends z.ZodType>(
  target: Target,
  schema: T,
) {
  return validator(target, (value, c) => {
    const parsed = schema.safeParse(value);

    return parsed.success
      ? (parsed.data as z.infer<T>)
      : c.json({ error: issues(parsed.error) }, 400);
  });
}

const KEEPALIVE_MS = 15_000;

async function streamJobs(
  mill: Mill,
  query: JobListQuery,
  snapshot: JobList,
  stream: SSEStreamingApi,
  ended: AbortSignal,
): Promise<void> {
  let sent = "";
  let dirty = false;
  let flushing = false;

  async function write(event: JobsEvent["event"], list: JobList): Promise<void> {
    const data = JSON.stringify(list);

    if (data !== sent) {
      sent = data;
      await stream.writeSSE({ event, data });
    }
  }

  async function flush(): Promise<void> {
    flushing = true;

    try {
      while (dirty && !ended.aborted) {
        dirty = false;
        await write("update", await mill.view(query));
      }
    } catch {
      stream.abort();
    } finally {
      flushing = false;
    }
  }

  await write("snapshot", snapshot);

  if (ended.aborted) {
    return;
  }

  const unsubscribe = mill.subscribe(() => {
    dirty = true;

    if (!flushing) {
      void flush();
    }
  });
  const keepalive = setInterval(() => void stream.write(": keepalive\n\n"), KEEPALIVE_MS);
  const done = Promise.withResolvers<void>();

  stream.onAbort(done.resolve);
  ended.addEventListener("abort", () => done.resolve(), { once: true });

  try {
    await done.promise;
  } finally {
    clearInterval(keepalive);
    unsubscribe();
  }
}

function repoKey(key: string) {
  if (!isRepoConfigKey(key)) {
    throw new ApiError(400, `${key} can't be set per repo`);
  }

  return key;
}

function globalKey(key: string) {
  if (!isConfigKey(key)) {
    throw new ApiError(400, `unknown config key ${key}`);
  }

  return key;
}

function parsedValue<T>(result: ParsedValue<T>): T {
  if (!result.ok) {
    throw new ApiError(400, result.error);
  }

  return result.value;
}

export interface AppOptions {
  version: string;
  shutdown: AbortSignal;
  onShutdown: () => void;
}

export function createApp(mill: Mill, { version, shutdown, onShutdown }: AppOptions) {
  return new Hono()
    .onError((error, c) =>
      c.json({ error: error.message }, error instanceof ApiError ? error.status : 500),
    )
    .get("/status", (c) => c.json({ ...mill.status(), version }))
    .post("/shutdown", (c) => {
      setImmediate(onShutdown);

      return c.json({ ok: true });
    })
    .post("/jobs", validate("json", addRequestSchema), async (c) =>
      c.json({ jobs: await mill.add(c.req.valid("json")) }),
    )
    .get("/jobs", validate("query", jobListQuerySchema), async (c) =>
      c.json(await mill.list(c.req.valid("query"))),
    )
    .get("/events", validate("query", jobListQuerySchema), async (c) => {
      const query = c.req.valid("query");
      const snapshot = await mill.list(query);

      return streamSSE(c, (stream) =>
        streamJobs(mill, query, snapshot, stream, AbortSignal.any([shutdown, c.req.raw.signal])),
      );
    })
    .get("/jobs/:id", validate("query", jobQuerySchema), async (c) => {
      const job = await mill.resolve(c.req.param("id"), c.req.valid("query").repo);

      return c.json(await mill.show(job));
    })
    .post("/jobs/:id/open", validate("query", jobQuerySchema), async (c) => {
      const job = await mill.resolve(c.req.param("id"), c.req.valid("query").repo);

      await mill.open(job);

      return c.json({ ok: true });
    })
    .post("/jobs/:id/cancel", validate("query", jobQuerySchema), async (c) => {
      const job = await mill.resolve(c.req.param("id"), c.req.valid("query").repo);

      return c.json({ state: await mill.cancel(job) });
    })
    .post("/clean", async (c) => c.json({ closed: await mill.clean() }))
    .post("/hooks/:event", validate("json", hookRequestSchema), async (c) => {
      const { runId, payload } = c.req.valid("json");

      return c.json({ output: await mill.hook(runId, c.req.param("event"), payload) });
    })
    .post("/jobs/:id/requeue", validate("query", jobQuerySchema), async (c) => {
      const job = await mill.resolve(c.req.param("id"), c.req.valid("query").repo);

      return c.json({ state: await mill.requeue(job) });
    })
    .get("/config", validate("query", configQuerySchema), async (c) => {
      const { repo } = c.req.valid("query");

      return c.json({
        config: mill.getConfig(),
        repo: repo === undefined ? undefined : await mill.getRepoConfig(repo),
      });
    })
    .put(
      "/config/:key",
      validate("query", configQuerySchema),
      validate("json", configSetSchema),
      async (c) => {
        const { repo } = c.req.valid("query");
        const { value } = c.req.valid("json");

        if (repo !== undefined) {
          const key = repoKey(c.req.param("key"));

          return c.json(
            await mill.setRepoConfig(repo, key, parsedValue(parseRepoConfigValue(key, value))),
          );
        }

        const key = globalKey(c.req.param("key"));

        return c.json(await mill.setConfig(key, parsedValue(parseConfigValue(key, value))));
      },
    )
    .delete("/config/:key", validate("query", configQuerySchema), async (c) => {
      const { repo } = c.req.valid("query");

      return c.json(
        repo === undefined
          ? await mill.setConfig(globalKey(c.req.param("key")), undefined)
          : await mill.setRepoConfig(repo, repoKey(c.req.param("key")), undefined),
      );
    })
    .get(
      "/prompts/:kind",
      validate("param", promptParamSchema),
      validate("query", configQuerySchema),
      async (c) =>
        c.json(await mill.getPrompt(c.req.valid("param").kind, c.req.valid("query").repo)),
    )
    .put(
      "/prompts/:kind",
      validate("param", promptParamSchema),
      validate("query", configQuerySchema),
      validate("json", promptSetSchema),
      async (c) =>
        c.json(
          await mill.setPrompt(
            c.req.valid("param").kind,
            c.req.valid("json").value,
            c.req.valid("query").repo,
          ),
        ),
    )
    .delete(
      "/prompts/:kind",
      validate("param", promptParamSchema),
      validate("query", configQuerySchema),
      async (c) =>
        c.json(
          await mill.setPrompt(c.req.valid("param").kind, undefined, c.req.valid("query").repo),
        ),
    );
}

export type AppType = ReturnType<typeof createApp>;
