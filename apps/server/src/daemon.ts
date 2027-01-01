import { rmSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import type { Server } from "node:net";
import { createAdaptorServer } from "@hono/node-server";
import { resolvePaths } from "@openmill/core";
import { openDb } from "@openmill/db";
import { createApp } from "./http/app.ts";
import { createConfigStore, readOrCreateWorkerId, type ConfigStore } from "./sys/config-store.ts";
import { createEventBus } from "./sys/events.ts";
import { acquirePidLock, listenUnixSocket } from "./sys/socket-lock.ts";
import { ghCli } from "./github/client.ts";
import { Mill } from "./mill/index.ts";
import { createRexRunner } from "./runner/rex/index.ts";
import type { Runners } from "./runner/types.ts";

export interface ServerOptions {
  version: string;
  log?: (message: string) => void;
}

export interface RunningServer {
  closed: Promise<void>;
  close(): Promise<void>;
}

export async function startServer(options: ServerOptions): Promise<RunningServer> {
  const paths = resolvePaths();

  await mkdir(paths.home, { recursive: true, mode: 0o700 });
  acquirePidLock(paths.pid, "server");

  const events = createEventBus(options.log);
  let db: ReturnType<typeof openDb> | undefined;
  let mill: Mill | undefined;
  let server: Server | undefined;
  const shutdown = new AbortController();
  let closing: Promise<void> | undefined;
  const closed = Promise.withResolvers<void>();

  function close(): Promise<void> {
    closing ??= (async () => {
      shutdown.abort();

      if (server?.listening) {
        await new Promise<void>((resolve) => server?.close(() => resolve()));
      }

      await mill?.close();
      db?.$client.close();
      rmSync(paths.pid, { force: true });
      closed.resolve();
    })();

    return closing;
  }

  try {
    db = openDb(paths.db);

    let started = false;
    const config: ConfigStore = await createConfigStore(paths.config, {
      onChange: () => {
        if (started) {
          mill?.schedule();
        }
      },
      signal: shutdown.signal,
      log: options.log,
    });
    const workerId = await readOrCreateWorkerId(paths.workerId);
    const runners: Runners = {
      rex: createRexRunner(paths.rexSession, options.log, shutdown.signal),
    };

    mill = new Mill({
      db,
      paths,
      config,
      workerId,
      runners,
      github: ghCli,
      events,
      log: options.log,
      debug: process.env.OPENMILL_DEBUG ? options.log : undefined,
    });
    server = createAdaptorServer({
      fetch: createApp(mill, {
        events,
        version: options.version,
        shutdown: shutdown.signal,
        onShutdown: () => void close(),
      }).fetch,
    }) as Server;

    await mill.prepare();
    await listenUnixSocket(server, paths.socket);
    started = true;
    mill.start();
  } catch (error) {
    await close();
    throw error;
  }

  return { closed: closed.promise, close };
}

export async function runServerForeground(options: ServerOptions): Promise<void> {
  const server = await startServer(options);

  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => void server.close());
  }

  await server.closed;
}
