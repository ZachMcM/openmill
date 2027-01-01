import type { Paths, StateServerStatus } from "@openmill/core";
import { createStateClient } from "../state/client.ts";
import { ensureRemoteServer, type EnsureRemoteServerOptions } from "./bootstrap.ts";
import { SshTunnel } from "./tunnel.ts";

export interface VerifyRemoteServerOptions extends Omit<EnsureRemoteServerOptions, "signal"> {
  name: string;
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
  name,
  sshTarget,
  paths,
  interactive,
  log,
  ...server
}: VerifyRemoteServerOptions): Promise<VerifiedServer> {
  const { warning } = await ensureRemoteServer(sshTarget, { ...server, interactive, log });
  const tunnel = new SshTunnel({ name, sshTarget, paths, server });

  try {
    await tunnel.start();

    return { status: await createStateClient({ socketPath: tunnel.socketPath }).status(), warning };
  } finally {
    await tunnel.close();
  }
}
