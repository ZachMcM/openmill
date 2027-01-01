import { rmSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import type { Server } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { createAdaptorServer } from "@hono/node-server";
import { LOCAL_SERVER, PROTOCOL_VERSION, resolvePaths } from "@openmill/core";
import { openDb, type Db } from "@openmill/db";
import { ghCli, type GitHub } from "./github/client.ts";
import { createApp } from "./http/app.ts";
import { probeStatus } from "./http/transport.ts";
import { Mill } from "./mill/index.ts";
import type { Notify } from "./notifier/index.ts";
import { createRexRunner } from "./runner/rex/index.ts";
import type { Runners } from "./runner/types.ts";
import { SshTunnel } from "./ssh/tunnel.ts";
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

// How long to hold worker.sock back for a remote server, so the first command usually finds it
// connected. The CLI gives the worker 10 seconds to start.
const REMOTE_CONNECT_GRACE_MS = 5_000;
const DRAIN_CHECK_MS = 1_000;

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
  let tunnel: SshTunnel | undefined;
  let closing: Promise<void> | undefined;
  const closed = Promise.withResolvers<void>();

  function close(): Promise<void> {
    closing ??= (async () => {
      shutdown.abort();

      // The mill writes its last changes through the tunnel, so it closes first.
      const drained = (mill?.close() ?? Promise.resolve()).then(() => true);

      // Those writes would hang on a tunnel that stopped answering, so stop waiting for it.
      if (tunnel) {
        while (!(await Promise.race([drained, sleep(DRAIN_CHECK_MS, false)]))) {
          if (!(await probeStatus(tunnel.socketPath))) {
            await tunnel.close();
            break;
          }
        }
      }

      await drained;

      const runningServer = server?.listening ? server : undefined;

      // A request stuck on a dead tunnel keeps the server open until the tunnel closes.
      await Promise.all([
        runningServer && new Promise<void>((resolve) => runningServer.close(() => resolve())),
        tunnel?.close(),
      ]);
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

    const { activeServer, servers } = config.get();
    const firstSync = Promise.withResolvers<void>();

    if (options.stateClient) {
      stateClient = options.stateClient;
    } else if (activeServer === LOCAL_SERVER) {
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
      const profile = servers[activeServer];

      if (!profile) {
        throw new Error(`unknown server "${activeServer}"`);
      }

      tunnel = new SshTunnel({
        name: activeServer,
        sshTarget: profile.ssh,
        paths,
        server: { clientVersion: options.version, protocolVersion: PROTOCOL_VERSION },
        onConnect: () => {
          if (!shutdown.signal.aborted) {
            void mill?.connect(stateClient).then(firstSync.resolve);
          }
        },
        log,
      });
      stateClient = createStateClient({ socketPath: tunnel.socketPath });
    }

    const runners: Runners = options.runners ?? {
      rex: createRexRunner(paths.rexSession, log, shutdown.signal),
    };

    mill = new Mill({
      stateClient,
      paths,
      config,
      workerId,
      activeServer,
      tunnelStatus: () => tunnel?.status() ?? null,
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
        unavailableReason: () => tunnelProblem(activeServer, tunnel),
      }).fetch,
    }) as Server;

    if (tunnel) {
      // An unreachable host must not keep the worker from starting; the tunnel keeps retrying.
      tunnel.start().catch(() => firstSync.resolve());
      await Promise.race([firstSync.promise, sleep(REMOTE_CONNECT_GRACE_MS)]);
    } else {
      await mill.connect(stateClient);
    }

    await listenUnixSocket(server, paths.workerSocket);
  } catch (error) {
    await close();
    throw error;
  }

  return { socketPath: paths.workerSocket, workerId, mill, closed: closed.promise, close };
}

function tunnelProblem(name: string, tunnel: SshTunnel | undefined): string | undefined {
  const status = tunnel?.status();

  if (!status) {
    return undefined;
  }

  if (status.state === "connected") {
    // ssh can outlive the server, and only a new tunnel starts the server again.
    return `server "${name}" isn't answering; if that doesn't clear up, run openmill worker stop and try again`;
  }

  return status.lastError
    ? `not connected to server "${name}": ${status.lastError}`
    : `still connecting to server "${name}"; try again in a moment`;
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
