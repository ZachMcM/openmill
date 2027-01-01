import { rmSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import type { Server } from "node:net";
import { createAdaptorServer } from "@hono/node-server";
import { resolvePaths } from "@openmill/core";
import { acquirePidLock, listenUnixSocket } from "../sys/socket-lock.ts";
import type { LocalMigration } from "./local-migration.ts";
import { createStateServer, type StateServer } from "./server.ts";

export interface StateServerOptions {
  version: string;
  home?: string;
  // For a machine's own server, whose database may predate workers and repo IDs. It runs before the
  // socket opens, so nothing can read a half-migrated database.
  migration?: LocalMigration;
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

  const shutdown = new AbortController();
  let state: StateServer | undefined;
  let closing: Promise<void> | undefined;
  const closed = Promise.withResolvers<void>();

  function close(): Promise<void> {
    closing ??= (async () => {
      shutdown.abort();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      state?.close();
      rmSync(paths.socket, { force: true });
      rmSync(paths.pid, { force: true });
      closed.resolve();
    })();

    return closing;
  }

  let server: Server;

  try {
    state = await createStateServer({
      dbPath: paths.db,
      version: options.version,
      shutdown: shutdown.signal,
      onShutdown: () => void close(),
      migration: options.migration,
      log: options.log,
    });
    server = createAdaptorServer({ fetch: state.app.fetch }) as Server;
    await listenUnixSocket(server, paths.socket);
  } catch (error) {
    shutdown.abort();
    state?.close();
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
