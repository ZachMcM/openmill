import { spawn } from "node:child_process";
import { closeSync, existsSync, fstatSync, openSync, readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import {
  PROTOCOL_VERSION,
  nextRemoteServerStep,
  onlineWorkers,
  serverVersionWarning,
  type Paths,
  type RunningServer,
  type WorkerPresence,
} from "@openmill/core";
import {
  createStateClient,
  lockOwner,
  probeStatus,
  socketFetch,
  type StateClient,
} from "@openmill/server/client";

const SHUTDOWN_TIMEOUT_MS = 2_000;
const STOP_TIMEOUT_MS = 15_000;
const START_TIMEOUT_MS = 10_000;
// How long a server that holds server.pid may take to open its socket.
const LOCK_GRACE_MS = 5_000;
const POLL_MS = 100;
const LOG_TAIL_LINES = 20;
// Each round makes one change, and a machine connecting over SSH can change the server in between.
const MAX_ROUNDS = 10;

// What listens on this machine's server.sock. The protocol version is null for a daemon from before
// the server and worker were split.
export interface LocalServer extends RunningServer {
  pid?: number;
}

type ServerPaths = Pick<Paths, "home" | "socket" | "pid" | "log">;

export function findLiveDaemonOwner(
  paths: Pick<Paths, "pid" | "workerPid">,
): { label: string; pid: number } | undefined {
  for (const [label, pidPath] of [
    ["openmill worker", paths.workerPid],
    ["openmill server", paths.pid],
  ] as const) {
    const pid = lockOwner(pidPath);

    if (pid !== undefined) {
      return { label, pid };
    }
  }

  return undefined;
}

export async function probeLocalServer(
  socketPath: string,
  workerId?: string,
): Promise<LocalServer | undefined> {
  const status = existsSync(socketPath) ? await probeStatus(socketPath) : undefined;

  if (!status) {
    return undefined;
  }

  const workers = Array.isArray(status.workers) ? (status.workers as WorkerPresence[]) : [];

  return {
    pid: Number.isInteger(status.pid) ? (status.pid as number) : undefined,
    version: typeof status.version === "string" ? status.version : "unknown",
    protocolVersion: typeof status.protocolVersion === "number" ? status.protocolVersion : null,
    otherWorkers: onlineWorkers(workers, workerId),
  };
}

// Stops the server, or a daemon from before the split. Both close their socket before the database,
// so this waits for server.pid too. Pass the server to replace to leave it alone if it changed or
// another machine connected since.
export async function stopLocalServer(
  paths: Pick<Paths, "socket" | "pid">,
  replacing?: { pid?: number; workerId?: string },
): Promise<boolean> {
  const server = await probeLocalServer(paths.socket, replacing?.workerId);

  if (!server) {
    return false;
  }

  if (replacing && (server.pid !== replacing.pid || server.otherWorkers.length > 0)) {
    return false;
  }

  const pid = server.pid ?? lockOwner(paths.pid);

  try {
    await socketFetch(paths.socket)("http://openmill/shutdown", {
      method: "POST",
      signal: AbortSignal.timeout(SHUTDOWN_TIMEOUT_MS),
    });
  } catch {
    // It may have exited since the probe.
  }

  const deadline = Date.now() + STOP_TIMEOUT_MS;

  while (Date.now() < deadline) {
    const owner = lockOwner(paths.pid);

    // Another machine can start a new server as soon as the lock is free.
    if (owner === undefined || owner !== pid) {
      return true;
    }

    await sleep(POLL_MS);
  }

  throw new Error(
    `the openmill server on ${paths.socket}${pid ? ` (pid ${pid})` : ""} didn't stop`,
  );
}

export interface EnsureLocalServerOptions {
  version: string;
  // This machine's worker, which doesn't count as another one using the server.
  workerId?: string;
  // The CLI file that runs the server. Defaults to the one running now.
  entry?: string;
  log?: (message: string) => void;
}

// Starts this machine's server in its own process, or replaces an older one. There is no lock against
// another machine doing the same over SSH: server.pid lets only one server run, and the loser looks
// again.
export async function ensureLocalServer(
  paths: ServerPaths,
  { version, workerId, entry = process.argv[1], log = () => {} }: EnsureLocalServerOptions,
): Promise<void> {
  for (let round = 0; round < MAX_ROUNDS; round += 1) {
    const running = await probeLocalServer(paths.socket, workerId);

    if (!running) {
      const owner = lockOwner(paths.pid);

      if (owner === undefined) {
        log("starting the local openmill server");
        await startServer(paths, entry as string);
      } else {
        await waitForOwner(paths, owner);
      }

      continue;
    }

    if (running.protocolVersion !== null) {
      const step = nextRemoteServerStep({
        clientVersion: version,
        protocolVersion: PROTOCOL_VERSION,
        installedVersion: version,
        running,
      });

      if (step.action === "reuse") {
        return;
      }
    }

    log(`stopping openmill v${running.version} on ${paths.socket}`);
    await stopLocalServer(paths, { pid: running.pid, workerId });
  }

  throw new Error("the local openmill server kept changing; try again");
}

async function waitForOwner(paths: ServerPaths, owner: number): Promise<void> {
  const deadline = Date.now() + LOCK_GRACE_MS;

  while (Date.now() < deadline) {
    if (lockOwner(paths.pid) !== owner || (await probeStatus(paths.socket))) {
      return;
    }

    await sleep(POLL_MS);
  }

  throw new Error(
    `process ${owner} holds ${paths.pid}, but no server answers on ${paths.socket}; stop that process and try again`,
  );
}

async function startServer(paths: ServerPaths, entry: string): Promise<void> {
  const log = openSync(paths.log, "a", 0o600);
  const logStart = fstatSync(log).size;
  const child = spawn(
    process.execPath,
    [...process.execArgv, entry, "server", "run", "--migrate-local"],
    {
      cwd: paths.home,
      detached: true,
      stdio: ["ignore", log, log],
      env: { ...process.env, OPENMILL_HOME: paths.home },
    },
  );

  closeSync(log);
  // Without a listener, a failed spawn would take this process down.
  child.once("error", () => {});
  child.unref();

  const exited = () =>
    child.pid === undefined || child.exitCode !== null || child.signalCode !== null;
  const deadline = Date.now() + START_TIMEOUT_MS;

  // Ours exits if another one took the lock first, and then that one is worth waiting for.
  while (Date.now() < deadline && !(exited() && lockOwner(paths.pid) === undefined)) {
    if (await probeStatus(paths.socket)) {
      return;
    }

    await sleep(POLL_MS);
  }

  throw new Error(
    `the openmill server didn't start; the end of ${paths.log}:\n${logTail(paths.log, logStart)}`,
  );
}

// The last lines a process wrote to a log that other runs share.
export function logTail(path: string, start: number): string {
  return readFileSync(path)
    .subarray(start)
    .toString("utf8")
    .trim()
    .split("\n")
    .slice(-LOG_TAIL_LINES)
    .join("\n");
}

export interface LocalConnection {
  stateClient: StateClient;
  warning: () => string | null;
}

// Checks the server each time the worker connects, since another version can take over the socket
// while the worker runs. A daemon from before the split would run the same jobs from the same
// database, so the worker must not carry on next to it.
export function connectLocalServer(
  paths: Pick<Paths, "socket">,
  { version, onIncompatible }: { version: string; onIncompatible: (reason: string) => void },
): LocalConnection {
  const client = createStateClient({ socketPath: paths.socket });
  let warning: string | undefined;

  async function check(): Promise<void> {
    const server = await probeLocalServer(paths.socket);

    if (!server) {
      throw new Error(`no server answers on ${paths.socket}`);
    }

    if (server.protocolVersion !== PROTOCOL_VERSION) {
      const reason = `openmill v${server.version} took over ${paths.socket} and can't work with this worker (v${version})`;

      onIncompatible(reason);
      throw new Error(reason);
    }

    warning = serverVersionWarning(version, server.version);
  }

  return {
    stateClient: {
      ...client,
      worker: {
        ...client.worker,
        events: async (query, options) => {
          await check();

          return client.worker.events(query, options);
        },
      },
    },
    warning: () => warning ?? null,
  };
}
