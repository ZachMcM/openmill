import { spawn } from "node:child_process";
import { closeSync, existsSync, fstatSync, mkdirSync, openSync } from "node:fs";
import { LOCAL_SERVER, resolvePaths, type WorkerStatus } from "@openmill/core";
import { ensureLocalServer, logTail, probeLocalServer, type LocalServer } from "@openmill/worker";
import { lockOwner } from "@openmill/server/client";
import { createClient, type Client } from "@openmill/worker/client";
import { readOrCreateWorkerId } from "@openmill/worker/config";
import pkg from "../../package.json" with { type: "json" };
import { spin } from "./ui.ts";

const TIMEOUT_MS = 10_000;
// A starting worker may first have to stop an older server and start its own.
const START_TIMEOUT_MS = 45_000;

export async function workerStatus(client: Client): Promise<WorkerStatus | undefined> {
  try {
    return await client.status();
  } catch {
    return undefined;
  }
}

export async function isRunning(client: Client): Promise<boolean> {
  return (await workerStatus(client)) !== undefined;
}

// The first worker to start creates it.
export async function machineWorkerId(): Promise<string | undefined> {
  const { workerId } = resolvePaths();

  return existsSync(workerId) ? readOrCreateWorkerId(workerId) : undefined;
}

// This machine's own server, whether or not it's the active one.
export async function localServer(): Promise<LocalServer | undefined> {
  return probeLocalServer(resolvePaths().socket, await machineWorkerId());
}

export async function waitFor(
  condition: () => Promise<boolean>,
  { isDone = (): boolean => false, timeoutMs = TIMEOUT_MS } = {},
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline && !isDone()) {
    if (await condition()) {
      return true;
    }

    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  return false;
}

export async function stopWorker(client: Client): Promise<void> {
  const paths = resolvePaths();

  await client.shutdown();

  // It closes its socket before it releases its lock, and another can't start until then.
  const stopped = async () =>
    !(await isRunning(client)) && lockOwner(paths.workerPid) === undefined;

  if (!(await waitFor(stopped))) {
    throw new Error("the openmill worker didn't stop");
  }
}

export function localClient(): Client {
  return createClient(resolvePaths().workerSocket);
}

export async function connect(): Promise<Client> {
  const client = localClient();
  const status = await workerStatus(client);

  if (status) {
    if (status.version === pkg.version) {
      if (status.activeServer === LOCAL_SERVER && !isConnected(status)) {
        await spin("starting the openmill server", () => restoreLocalServer(client));
      }

      return client;
    }

    await spin("restarting the openmill worker", () => stopWorker(client));
  }

  return spin("starting the openmill worker", () => start(client));
}

export function isConnected(status: WorkerStatus | undefined): boolean {
  return status !== undefined && status.serverConnected && status.serverVersion !== null;
}

// The worker never restarts a server that was stopped or crashed, but it does reconnect to one.
async function restoreLocalServer(client: Client): Promise<void> {
  await ensureLocalServer(resolvePaths(), {
    version: pkg.version,
    workerId: await machineWorkerId(),
  });

  if (!(await waitFor(async () => isConnected(await workerStatus(client))))) {
    throw new Error("the worker didn't reconnect to the local server; run openmill worker stop");
  }
}

async function start(client: Client): Promise<Client> {
  const paths = resolvePaths();

  mkdirSync(paths.home, { recursive: true, mode: 0o700 });

  const log = openSync(paths.workerLog, "a", 0o600);
  const logStart = fstatSync(log).size;
  const child = spawn(
    process.execPath,
    [...process.execArgv, process.argv[1] as string, "worker", "run"],
    {
      detached: true,
      stdio: ["ignore", log, log],
    },
  );

  closeSync(log);
  child.unref();

  if (
    await waitFor(() => isRunning(client), {
      // Ours exits if another command started a worker first, and then that one is worth waiting for.
      isDone: () => child.exitCode !== null && lockOwner(paths.workerPid) === undefined,
      timeoutMs: START_TIMEOUT_MS,
    })
  ) {
    return client;
  }

  throw new Error(
    `the openmill worker didn't start; the end of ${paths.workerLog}:\n${logTail(paths.workerLog, logStart)}`,
  );
}
