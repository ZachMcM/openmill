import { existsSync, readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import type { Paths } from "@openmill/core";
import { probeStatus, socketFetch } from "@openmill/server/client";

const LEGACY_SHUTDOWN_TIMEOUT_MS = 2_000;
const LEGACY_STOP_TIMEOUT_MS = 10_000;
const LEGACY_POLL_MS = 100;

export type LegacyProbe =
  | { kind: "none" }
  | { kind: "legacy"; pid?: number; version?: string }
  | { kind: "state-server"; pid?: number; version?: string };

function readPidFile(pidPath: string): number | undefined {
  try {
    const pid = Number(readFileSync(pidPath, "utf8").trim());

    return Number.isInteger(pid) && pid > 0 ? pid : undefined;
  } catch {
    return undefined;
  }
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);

    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function findLiveDaemonOwner(
  paths: Pick<Paths, "pid" | "workerPid">,
): { label: string; pid: number } | undefined {
  for (const [label, pidPath] of [
    ["openmill worker", paths.workerPid],
    ["openmill server", paths.pid],
  ] as const) {
    const pid = readPidFile(pidPath);

    if (pid !== undefined && isPidAlive(pid)) {
      return { label, pid };
    }
  }

  return undefined;
}

export async function probeLegacyDaemon(socketPath: string): Promise<LegacyProbe> {
  if (!existsSync(socketPath)) {
    return { kind: "none" };
  }

  const status = await probeStatus(socketPath);

  if (!status) {
    return { kind: "none" };
  }

  const pid =
    typeof status.pid === "number" && Number.isInteger(status.pid) ? status.pid : undefined;
  const version = typeof status.version === "string" ? status.version : undefined;

  return typeof status.protocolVersion === "number"
    ? { kind: "state-server", pid, version }
    : { kind: "legacy", pid, version };
}

// Pre-split daemons listened on server.sock without reporting protocolVersion and closed their
// socket before draining in-flight work, closing SQLite, and removing server.pid. Shut one down
// and wait for both its socket and its PID lock to clear before opening openmill.db.
export async function stopLegacyDaemon(
  paths: Pick<Paths, "socket" | "pid">,
  log: (message: string) => void = () => {},
  options: { rejectStateServer?: boolean } = {},
): Promise<boolean> {
  const probe = await probeLegacyDaemon(paths.socket);

  if (probe.kind === "state-server") {
    if (options.rejectStateServer) {
      throw new Error(
        `an openmill state server is already running on ${paths.socket}; stop it before starting the local worker`,
      );
    }

    return false;
  }

  if (probe.kind === "none") {
    return false;
  }

  const pid = probe.pid ?? readPidFile(paths.pid);

  log(`stopping legacy openmill daemon on ${paths.socket} before starting local worker`);

  try {
    await socketFetch(paths.socket)("http://openmill/shutdown", {
      method: "POST",
      signal: AbortSignal.timeout(LEGACY_SHUTDOWN_TIMEOUT_MS),
    });
  } catch {
    // The daemon may have exited between the probe and the shutdown request.
  }

  const deadline = Date.now() + LEGACY_STOP_TIMEOUT_MS;

  while (Date.now() < deadline) {
    const socketUp = (await probeStatus(paths.socket)) !== undefined;
    const pidFileHeld = readPidFile(paths.pid);
    const lockHeld = pidFileHeld !== undefined && isPidAlive(pidFileHeld);
    // In tests an in-process stub may report process.pid without holding paths.pid.
    const processAlive = pid !== undefined && pid !== process.pid && isPidAlive(pid);

    if (!socketUp && !lockHeld && !processAlive) {
      return true;
    }

    await sleep(LEGACY_POLL_MS);
  }

  throw new Error(`legacy openmill daemon on ${paths.socket} did not stop in time`);
}
