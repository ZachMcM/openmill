import type { WorkerPresence } from "./state-api.ts";
import { compareVersions, isNewerVersion, parseVersion } from "./versions.ts";

export interface RunningServer {
  version: string;
  // Null for daemons from before the state server existed.
  protocolVersion: number | null;
  // Names of the connected workers, not counting the one that is asking.
  otherWorkers: string[];
}

export interface RemoteServerState {
  clientVersion: string;
  protocolVersion: number;
  // Null or unparseable when there is no working bundle.
  installedVersion: string | null;
  running: RunningServer | null;
}

export type RemoteServerStep =
  | { action: "install" }
  | { action: "start" }
  | { action: "restart"; version: string }
  | { action: "reuse"; version: string; protocolVersion: number; warning?: string };

export function onlineWorkers(workers: readonly WorkerPresence[], exceptId?: string): string[] {
  return workers.filter(({ id, online }) => online && id !== exceptId).map(({ name }) => name);
}

// What to tell the user about a server they can keep using on a different version.
export function serverVersionWarning(clientVersion: string, version: string): string | undefined {
  const order = compareVersions(clientVersion, version);

  if (order === 0) {
    return undefined;
  }

  return order < 0
    ? `server is newer (v${version}); run openmill update when convenient`
    : `server is older (v${version}) and was left running for the other machines on it; run openmill server stop to upgrade it`;
}

// Picks the next change to make, after which the caller looks at the host again. Another machine may
// share the server, so a newer one is never replaced or restarted, and an older one only when no other
// worker is connected.
export function nextRemoteServerStep({
  clientVersion,
  protocolVersion,
  installedVersion,
  running,
}: RemoteServerState): RemoteServerStep {
  const needsInstall =
    installedVersion === null ||
    parseVersion(installedVersion) === null ||
    isNewerVersion(clientVersion, installedVersion);

  if (!running) {
    return { action: needsInstall ? "install" : "start" };
  }

  const { version } = running;

  if (running.protocolVersion === null) {
    throw new Error(
      `an older openmill (v${version}) is running its own jobs there; update it on that machine, then stop it with \`openmill server stop\``,
    );
  }

  const order = compareVersions(clientVersion, version);

  if (order > 0) {
    if (running.otherWorkers.length > 0) {
      const names = running.otherWorkers.join(", ");

      if (running.protocolVersion !== protocolVersion) {
        throw new Error(
          `the server (v${version}) is too old for this openmill (v${clientVersion}), and ${names} ${running.otherWorkers.length === 1 ? "is" : "are"} still using it; update openmill there, then run \`openmill server stop\` on one of those machines`,
        );
      }

      return {
        action: "reuse",
        version,
        protocolVersion,
        warning: serverVersionWarning(clientVersion, version),
      };
    }

    return needsInstall ? { action: "install" } : { action: "restart", version };
  }

  if (running.protocolVersion !== protocolVersion) {
    throw new Error(
      `the server (v${version}) isn't compatible with this openmill (v${clientVersion}); run \`openmill update\` on this machine`,
    );
  }

  if (order < 0) {
    return {
      action: "reuse",
      version,
      protocolVersion,
      warning: serverVersionWarning(clientVersion, version),
    };
  }

  return needsInstall ? { action: "install" } : { action: "reuse", version, protocolVersion };
}
