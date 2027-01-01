import { rmSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import type { Server } from "node:net";
import { createAdaptorServer } from "@hono/node-server";
import { resolvePaths } from "@openmill/core";
import { openDb, type Db } from "@openmill/db";
import { createEventBus } from "../sys/events.ts";
import { acquirePidLock, listenUnixSocket } from "../sys/socket-lock.ts";
import { createStateApp } from "./app.ts";
import { StateStore } from "./store.ts";

export interface StateServerOptions {
  version: string;
  home?: string;
  log?: (message: string) => void;
}

export interface RunningStateServer {
  socketPath: string;
  closed: Promise<void>;
  close(): Promise<void>;
}

export async function startStateServer(options: StateServerOptions): Promise<RunningStateServer> {
  const paths = resolvePaths(options.home);

  await mkdir(paths.home, { recursive: true, mode: 0o700 });
  acquirePidLock(paths.pid, "state server");

  const events = createEventBus(options.log);
  const shutdown = new AbortController();
  let db: Db | undefined;
  let closing: Promise<void> | undefined;
  const closed = Promise.withResolvers<void>();

  function close(): Promise<void> {
    closing ??= (async () => {
      shutdown.abort();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      db?.close();
      rmSync(paths.socket, { force: true });
      rmSync(paths.pid, { force: true });
      closed.resolve();
    })();

    return closing;
  }

  let server: Server;

  try {
    db = openDb(paths.db);

    const store = new StateStore({ db, events });
    const app = createStateApp(store, {
      events,
      version: options.version,
      shutdown: shutdown.signal,
      onShutdown: () => void close(),
    });

    server = createAdaptorServer({ fetch: app.fetch }) as Server;
    await listenUnixSocket(server, paths.socket);
  } catch (error) {
    shutdown.abort();
    db?.close();
    rmSync(paths.socket, { force: true });
    rmSync(paths.pid, { force: true });
    throw error;
  }

  return { socketPath: paths.socket, closed: closed.promise, close };
}

export async function runStateServerForeground(options: StateServerOptions): Promise<void> {
  const server = await startStateServer(options);
  const onSignal = () => void server.close();

  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, onSignal);
  }

  try {
    await server.closed;
  } finally {
    for (const signal of ["SIGINT", "SIGTERM"] as const) {
      process.off(signal, onSignal);
    }
  }
}
