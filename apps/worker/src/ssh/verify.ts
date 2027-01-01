import { randomUUID } from "node:crypto";
import type { Paths, StateServerStatus } from "@openmill/core";
import { createStateClient } from "@openmill/server/client";
import { ensureRemoteServer, type EnsureRemoteServerOptions } from "./bootstrap.ts";
import { SshTunnel } from "./tunnel.ts";

export interface VerifyRemoteServerOptions extends Omit<EnsureRemoteServerOptions, "signal"> {
  sshTarget: string;
  paths: Pick<Paths, "tunnelsDir">;
}

export interface VerifiedServer {
  status: StateServerStatus;
  warning?: string;
}

// Sets up the server on the host and reads its status the way a worker would, through a tunnel that
// closes again afterwards. Only the setup can ask about a host key, since the tunnel has no terminal.
export async function verifyRemoteServer({
  sshTarget,
  paths,
  interactive,
  log,
  ...server
}: VerifyRemoteServerOptions): Promise<VerifiedServer> {
  const { warning } = await ensureRemoteServer(sshTarget, { ...server, interactive, log });
  // The name picks the socket path, which must not be one that a running worker uses.
  const tunnel = new SshTunnel({ name: `verify-${randomUUID()}`, sshTarget, paths, server });

  try {
    await tunnel.start();

    return { status: await createStateClient({ socketPath: tunnel.socketPath }).status(), warning };
  } finally {
    await tunnel.close();
  }
}
