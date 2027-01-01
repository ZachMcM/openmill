import { spawn } from "node:child_process";
import { mkdirSync, openSync } from "node:fs";
import { resolvePaths, type WorkerStatus } from "@openmill/core";
import {
  findLiveDaemonOwner,
  probeLegacyDaemon,
  stopLegacyDaemon,
  type LegacyProbe,
} from "@openmill/server";
import { createClient, type Client } from "@openmill/server/client";
import pkg from "../../package.json" with { type: "json" };
import { spin } from "./ui.ts";

const TIMEOUT_MS = 10_000;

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

export function legacyDaemonStatus(): Promise<LegacyProbe> {
  return probeLegacyDaemon(resolvePaths().socket);
}

export function stopLegacyServer(): Promise<boolean> {
  return stopLegacyDaemon(resolvePaths());
}

export async function waitFor(
  condition: () => Promise<boolean>,
  isDone = () => false,
): Promise<boolean> {
  const deadline = Date.now() + TIMEOUT_MS;

  while (Date.now() < deadline && !isDone()) {
    if (await condition()) {
      return true;
    }

    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  return false;
}

// A daemon closes its socket before it releases its lock, and another can't start until then.
export function isUnlocked(pidPath: string): boolean {
  return findLiveDaemonOwner({ pid: pidPath, workerPid: pidPath }) === undefined;
}

export async function stopWorker(client: Client): Promise<void> {
  const paths = resolvePaths();

  await client.shutdown();

  const stopped = async () => !(await isRunning(client)) && isUnlocked(paths.workerPid);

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
      return client;
    }

    await spin("restarting the openmill worker", () => stopWorker(client));
  }

  return spin("starting the openmill worker", () => start(client));
}

async function start(client: Client): Promise<Client> {
  const paths = resolvePaths();

  mkdirSync(paths.home, { recursive: true, mode: 0o700 });

  const log = openSync(paths.workerLog, "a");
  const child = spawn(
    process.execPath,
    [...process.execArgv, process.argv[1] as string, "worker", "run"],
    {
      detached: true,
      stdio: ["ignore", log, log],
    },
  );

  child.unref();

  if (
    await waitFor(
      () => isRunning(client),
      () => child.exitCode !== null,
    )
  ) {
    return client;
  }

  throw new Error(`the openmill worker didn't start; see ${paths.workerLog}`);
}
