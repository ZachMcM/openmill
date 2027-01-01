import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { MIN_NODE_MAJOR, nextRemoteServerStep, type RunningServer } from "@openmill/core";
import { locateBundle } from "./bundle.ts";
import { parseResult, probeScript, programScript, uploadCommand } from "./remote-scripts.ts";
import { runSsh, type SshOptions } from "./ssh.ts";

const COMMAND_TIMEOUT_MS = 60_000;
const UPLOAD_TIMEOUT_MS = 5 * 60_000;
// Each round makes one change, and other machines can change the same server between rounds.
const MAX_ROUNDS = 10;

export interface EnsureRemoteServerOptions {
  clientVersion: string;
  protocolVersion: number;
  interactive?: boolean;
  // The remote openmill home. Defaults to ~/.openmill there.
  remoteHome?: string;
  signal?: AbortSignal;
  log?: (message: string) => void;
}

export interface RemoteServer {
  remoteSocketPath: string;
  version: string;
  protocolVersion: number;
  warning?: string;
}

type Probe =
  | { node: null; found: string }
  | {
      node: string;
      home: string;
      installedVersion: string | null;
      running: RunningServer | null;
    };

export async function ensureRemoteServer(
  sshTarget: string,
  options: EnsureRemoteServerOptions,
): Promise<RemoteServer> {
  const { clientVersion, protocolVersion, remoteHome, log = () => {} } = options;
  const ssh: SshOptions = {
    interactive: options.interactive,
    signal: options.signal,
    timeoutMs: COMMAND_TIMEOUT_MS,
  };

  // The script goes over stdin so the remote login shell never has to parse it.
  async function runScript<T>(script: string): Promise<T> {
    const output = await runSsh(sshTarget, "sh -s", { ...ssh, input: script });
    const result = parseResult<T>(output);

    if (result === undefined) {
      throw new Error(`unexpected output from ${sshTarget}: ${output.trim().slice(-500)}`);
    }

    return result;
  }

  for (let round = 0; round < MAX_ROUNDS; round += 1) {
    const probe = await runScript<Probe>(probeScript(remoteHome));

    if (probe.node === null) {
      throw new Error(
        `${sshTarget} needs Node ${MIN_NODE_MAJOR} or later${probe.found ? `, found ${probe.found}` : ""}; install it from https://nodejs.org/en/download`,
      );
    }

    const { node, home } = probe;
    const step = nextRemoteServerStep({
      clientVersion,
      protocolVersion,
      installedVersion: probe.installedVersion,
      running: probe.running,
    });

    switch (step.action) {
      case "reuse":
        return {
          remoteSocketPath: `${home}/server.sock`,
          version: step.version,
          protocolVersion: step.protocolVersion,
          warning: step.warning,
        };
      case "install": {
        log(`installing openmill v${clientVersion} on ${sshTarget}`);

        // Keeps the .mjs extension so Node can run it for the version check.
        const upload = `${home}/bin/openmill.${randomUUID()}.tmp.mjs`;

        await runSsh(sshTarget, uploadCommand(upload), {
          ...ssh,
          input: await readFile(locateBundle()),
          timeoutMs: UPLOAD_TIMEOUT_MS,
        });

        const { uploaded } = await runScript<{ uploaded: string | null }>(
          programScript("install", {
            node,
            home,
            args: [upload, probe.installedVersion ?? "", clientVersion],
          }),
        );

        if (uploaded !== clientVersion) {
          throw new Error(
            `the openmill bundle sent to ${sshTarget} reports ${uploaded ?? "no version"} instead of ${clientVersion}`,
          );
        }

        break;
      }
      case "restart": {
        log(`stopping openmill v${step.version} on ${sshTarget}`);

        const { stopped } = await runScript<{ stopped: boolean }>(
          programScript("stop", { node, home, args: [step.version] }),
        );

        if (!stopped) {
          throw new Error(`the openmill server on ${sshTarget} didn't stop`);
        }

        break;
      }
      case "start": {
        log(`starting the openmill server on ${sshTarget}`);

        const start = await runScript<
          { started: true } | { started: false; lockOwner: number | null; log: string }
        >(programScript("start", { node, home }));

        if (!start.started) {
          throw new Error(
            start.lockOwner === null
              ? `the openmill server on ${sshTarget} didn't start; the end of ${home}/server.log:\n${start.log}`
              : `openmill on ${sshTarget} is using its own local server (pid ${start.lockOwner}); stop it with \`openmill server stop\` on that machine first`,
          );
        }

        break;
      }
    }
  }

  throw new Error(`the openmill server on ${sshTarget} kept changing; try again`);
}
