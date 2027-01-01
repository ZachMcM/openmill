import { compareVersions, isNewerVersion, parseVersion } from "./versions.ts";

export interface RunningServer {
  version: string;
  // Null for daemons from before the state server existed.
  protocolVersion: number | null;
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

// Picks the next change to make, after which the caller looks at the host again. Another machine may
// share the server, so a newer one is never replaced or restarted.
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
      warning: `server is newer (v${version}); run openmill update when convenient`,
    };
  }

  return needsInstall ? { action: "install" } : { action: "reuse", version, protocolVersion };
}
