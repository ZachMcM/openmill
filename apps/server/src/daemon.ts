import { rmSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import type { Server } from "node:net";
import { createAdaptorServer } from "@hono/node-server";
import { LOCAL_SERVER, resolvePaths } from "@openmill/core";
import { openDb, type Db } from "@openmill/db";
import { ghCli, type GitHub } from "./github/client.ts";
import { createApp } from "./http/app.ts";
import { Mill } from "./mill/index.ts";
import type { Notify } from "./notifier/index.ts";
import { createRexRunner } from "./runner/rex/index.ts";
import type { Runners } from "./runner/types.ts";
import { createStateApp } from "./state/app.ts";
import { createStateClient, type StateClient } from "./state/client.ts";
import { StateStore } from "./state/store.ts";
import {
  createConfigStore,
  readOrCreateWorkerId,
  resolveWorkerName,
  type ConfigStore,
} from "./sys/config-store.ts";
import { createEventBus } from "./sys/events.ts";
import { acquirePidLock, listenUnixSocket } from "./sys/socket-lock.ts";
import { migrateLocalDb, stopLegacyDaemon } from "./worker/local-migration.ts";

export interface WorkerOptions {
  version: string;
  home?: string;
  stateClient?: StateClient;
  runners?: Runners;
  github?: GitHub;
  notifier?: Notify;
  log?: (message: string) => void;
  debug?: (message: string) => void;
}

export interface RunningWorker {
  socketPath: string;
  workerId: string;
  mill: Mill;
  closed: Promise<void>;
  close(): Promise<void>;
}

export async function startWorker(options: WorkerOptions): Promise<RunningWorker> {
  const paths = resolvePaths(options.home);
  const log = options.log ?? (() => {});

  await mkdir(paths.home, { recursive: true, mode: 0o700 });
  acquirePidLock(paths.workerPid, "worker");

  const shutdown = new AbortController();
  let localDb: Db | undefined;
  let heldLocalDbLock = false;
  let config: ConfigStore | undefined;
  let mill: Mill | undefined;
  let server: Server | undefined;
  let closing: Promise<void> | undefined;
  const closed = Promise.withResolvers<void>();

  function close(): Promise<void> {
    closing ??= (async () => {
      shutdown.abort();
      await mill?.close();

      if (server?.listening) {
        const runningServer = server;

        await new Promise<void>((resolve) => runningServer.close(() => resolve()));
      }

      localDb?.close();

      if (heldLocalDbLock) {
        rmSync(paths.pid, { force: true });
      }

      rmSync(paths.workerSocket, { force: true });
      rmSync(paths.workerPid, { force: true });
      closed.resolve();
    })();

    return closing;
  }

  let workerId: string;
  let stateClient: StateClient;

  try {
    config = await createConfigStore(paths.config, {
      onChange: () => mill?.schedule(),
      signal: shutdown.signal,
      log,
    });
    workerId = await readOrCreateWorkerId(paths.workerId);

    if (options.stateClient) {
      stateClient = options.stateClient;
    } else if (config.get().activeServer === LOCAL_SERVER) {
      await stopLegacyDaemon(paths, log, { rejectStateServer: true });
      // Share server.pid while hosting openmill.db so neither an older rolled-back daemon nor a
      // standalone state server can open the same database concurrently.
      acquirePidLock(paths.pid, "local state server");
      heldLocalDbLock = true;
      localDb = openDb(paths.db);
      await migrateLocalDb(localDb, {
        workerId,
        workerName: resolveWorkerName(config.get()),
      });

      const localEvents = createEventBus(log);
      const localStore = new StateStore({ db: localDb, events: localEvents });
      const localApp = createStateApp(localStore, {
        events: localEvents,
        version: options.version,
        shutdown: shutdown.signal,
        onShutdown: () => void close(),
      });

      stateClient = createStateClient({ app: localApp });
    } else {
      throw new Error(
        `remote server profile "${config.get().activeServer}" requires SSH transport`,
      );
    }

    const runners: Runners = options.runners ?? {
      rex: createRexRunner(paths.rexSession, log, shutdown.signal),
    };

    mill = new Mill({
      stateClient,
      paths,
      config,
      workerId,
      runners,
      github: options.github ?? ghCli,
      notifier: options.notifier,
      log,
      debug: options.debug ?? (process.env.OPENMILL_DEBUG ? log : undefined),
    });

    server = createAdaptorServer({
      fetch: createApp(mill, {
        version: options.version,
        shutdown: shutdown.signal,
        onShutdown: () => void close(),
      }).fetch,
    }) as Server;

    await mill.connect(stateClient);
    await listenUnixSocket(server, paths.workerSocket);
  } catch (error) {
    await close();
    throw error;
  }

  return { socketPath: paths.workerSocket, workerId, mill, closed: closed.promise, close };
}

export async function runWorkerForeground(options: WorkerOptions): Promise<void> {
  const worker = await startWorker(options);
  const onSignal = () => void worker.close();

  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, onSignal);
  }

  try {
    await worker.closed;
  } finally {
    for (const signal of ["SIGINT", "SIGTERM"] as const) {
      process.off(signal, onSignal);
    }
  }
}
