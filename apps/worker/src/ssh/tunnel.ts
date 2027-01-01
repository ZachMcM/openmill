import { spawn, type ChildProcess } from "node:child_process";
import { rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import type { Paths, TunnelStatus } from "@openmill/core";
import { probeStatus } from "@openmill/server/client";
import { ensureRemoteServer, type EnsureRemoteServerOptions } from "./bootstrap.ts";
import { prepareSocketDir, tunnelSocketPath } from "./socket-path.ts";
import { describeSshFailure, forwardingRefused, sshArgs } from "./ssh.ts";

const MIN_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 30_000;
const READY_TIMEOUT_MS = 20_000;
const READY_POLL_MS = 100;
const KILL_GRACE_MS = 2_000;
const STDERR_LIMIT = 4_096;

export interface SshTunnelOptions {
  name: string;
  sshTarget: string;
  paths: Pick<Paths, "tunnelsDir">;
  server: Omit<EnsureRemoteServerOptions, "interactive" | "signal" | "log">;
  // Runs each time the tunnel comes up, including the first.
  onConnect?: () => void;
  log?: (message: string) => void;
}

interface SshProcess {
  child: ChildProcess;
  stderr: () => string;
  // Resolves with the reason once ssh is gone.
  exited: Promise<string>;
}

export class SshTunnel {
  readonly socketPath: string;
  private readonly options: SshTunnelOptions;
  private readonly log: (message: string) => void;
  private readonly abort = new AbortController();
  private state: TunnelStatus["state"] = "connecting";
  private lastError: string | null = null;
  private warning: string | null = null;
  private ssh: SshProcess | undefined;
  private started: Promise<void> | undefined;
  private loop: Promise<void> | undefined;

  constructor(options: SshTunnelOptions) {
    this.options = options;
    this.log = options.log ?? (() => {});
    this.socketPath = tunnelSocketPath(options.paths.tunnelsDir, options.name, [tmpdir(), "/tmp"]);
  }

  status(): TunnelStatus {
    return {
      state: this.state,
      lastError: this.lastError,
    };
  }

  serverWarning(): string | null {
    return this.warning;
  }

  // Settles with the outcome of the first attempt. The tunnel keeps retrying until close().
  start(): Promise<void> {
    if (!this.started) {
      const first = Promise.withResolvers<void>();

      this.started = first.promise;
      this.loop = this.run(first);
    }

    return this.started;
  }

  async close(): Promise<void> {
    this.abort.abort();

    if (this.ssh) {
      await stop(this.ssh);
    }

    await this.loop;
  }

  private async run(first: PromiseWithResolvers<void>): Promise<void> {
    const { signal } = this.abort;
    let backoff = MIN_BACKOFF_MS;

    while (!signal.aborted) {
      try {
        const ssh = await this.connect();
        const connectedAt = Date.now();

        this.state = "connected";
        this.lastError = null;
        this.log(`connected to ${this.options.name} (${this.options.sshTarget})`);
        first.resolve();
        this.options.onConnect?.();

        const reason = await ssh.exited;

        if (Date.now() - connectedAt > MAX_BACKOFF_MS) {
          backoff = MIN_BACKOFF_MS;
        }

        this.lastError = reason;
      } catch (error) {
        this.lastError = error instanceof Error ? error.message : String(error);
        first.reject(error);
      } finally {
        if (this.ssh) {
          await stop(this.ssh);
          this.ssh = undefined;
        }

        rmSync(this.socketPath, { force: true });
      }

      if (signal.aborted) {
        break;
      }

      this.state = "reconnecting";
      this.log(`${this.lastError}; trying ${this.options.name} again in ${backoff / 1_000}s`);
      await sleep(backoff, undefined, { signal }).catch(() => {});
      backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
    }

    first.reject(new Error("the tunnel was closed"));
  }

  private async connect(): Promise<SshProcess> {
    const { sshTarget, server } = this.options;
    const { signal } = this.abort;
    const remote = await ensureRemoteServer(sshTarget, { ...server, signal, log: this.log });

    if (remote.warning && remote.warning !== this.warning) {
      this.log(remote.warning);
    }

    this.warning = remote.warning ?? null;
    prepareSocketDir(this.socketPath);
    rmSync(this.socketPath, { force: true });

    const ssh = spawnTunnel(sshTarget, this.socketPath, remote.remoteSocketPath);

    this.ssh = ssh;

    let exitReason: string | undefined;

    void ssh.exited.then((reason) => (exitReason = reason));

    const deadline = Date.now() + READY_TIMEOUT_MS;

    while (Date.now() < deadline) {
      signal.throwIfAborted();

      if (exitReason !== undefined) {
        throw new Error(exitReason);
      }

      if ((await probeStatus(this.socketPath)) !== undefined) {
        return ssh;
      }

      // The server answered on the host a moment ago, so sshd must be refusing to forward.
      if (forwardingRefused(ssh.stderr())) {
        throw new Error(
          `${sshTarget} refused to forward a Unix socket; set \`AllowStreamLocalForwarding yes\` in its sshd_config`,
        );
      }

      await sleep(READY_POLL_MS);
    }

    throw new Error(`the openmill server on ${sshTarget} didn't answer through the SSH tunnel`);
  }
}

function spawnTunnel(target: string, localSocket: string, remoteSocket: string): SshProcess {
  const args = sshArgs(target, {
    options: [
      "-N",
      "-o",
      "ExitOnForwardFailure=yes",
      "-o",
      "ServerAliveInterval=15",
      "-o",
      "ServerAliveCountMax=3",
      // A shared master connection would own the forward and outlive this process.
      "-o",
      "ControlMaster=no",
      "-o",
      "ControlPath=none",
      "-L",
      `${localSocket}:${remoteSocket}`,
    ],
  });
  const child = spawn("ssh", args, { cwd: homedir(), stdio: ["ignore", "ignore", "pipe"] });
  const killOnExit = () => void child.kill();
  const { promise: exited, resolve } = Promise.withResolvers<string>();
  let stderr = "";

  process.once("exit", killOnExit);
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => (stderr = (stderr + chunk).slice(-STDERR_LIMIT)));
  child.once("error", (error) => {
    process.off("exit", killOnExit);
    resolve(`couldn't run ssh: ${error.message}`);
  });
  child.once("close", () => {
    process.off("exit", killOnExit);
    resolve(describeSshFailure(target, stderr));
  });

  return { child, stderr: () => stderr, exited };
}

async function stop({ child, exited }: SshProcess): Promise<void> {
  child.kill("SIGTERM");

  const kill = setTimeout(() => child.kill("SIGKILL"), KILL_GRACE_MS);

  await exited;
  clearTimeout(kill);
}
