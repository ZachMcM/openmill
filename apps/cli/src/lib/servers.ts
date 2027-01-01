import { existsSync } from "node:fs";
import * as p from "@clack/prompts";
import {
  FINISHED_STATES,
  JOB_STATES,
  LOCAL_SERVER,
  PROTOCOL_VERSION,
  onlineWorkers,
  resolvePaths,
  validateServerName,
  type Config,
  type WorkerStatus,
} from "@openmill/core";
import { stopLocalServer, verifyRemoteServer, type LocalServer } from "@openmill/worker";
import type { Client } from "@openmill/worker/client";
import { readConfig, setActiveServer, writeServerProfiles } from "@openmill/worker/config";
import pkg from "../../package.json" with { type: "json" };
import {
  connect,
  isConnected,
  isRunning,
  localClient,
  localServer,
  machineWorkerId,
  stopWorker,
  workerStatus,
} from "./connect.ts";
import { answer, isInteractive, spin, warn } from "./ui.ts";

type Servers = Config["servers"];

// Jobs their worker still acts on, including done and failed ones, whose PRs it watches.
const ACTIVE_STATES = JOB_STATES.filter((state) => !FINISHED_STATES.includes(state));

export function serverLabel(name: string, servers: Servers): string {
  return Object.hasOwn(servers, name) ? `${name} (${servers[name]?.ssh})` : name;
}

// Why the worker can't use its server right now, if it can't.
export function serverProblem(status: WorkerStatus): string | undefined {
  if (isConnected(status)) {
    return undefined;
  }

  return status.tunnel?.lastError ?? "the server isn't answering";
}

// Asks before stopping a server that other machines are using.
export async function confirmStop(
  server: string,
  others: readonly string[],
  force: boolean,
): Promise<boolean> {
  if (others.length === 0) {
    return true;
  }

  warn(
    `${others.join(", ")} ${others.length === 1 ? "is" : "are"} connected to ${server} and can't start or update jobs while it's stopped.`,
  );

  if (force) {
    return true;
  }

  if (!isInteractive()) {
    throw new Error("run openmill server stop --force to stop it anyway");
  }

  return answer(await p.confirm({ message: `Stop ${server}?`, initialValue: false }));
}

export async function confirmStopLocal(force: boolean): Promise<boolean> {
  return confirmStop("this machine's server", (await localServer())?.otherWorkers ?? [], force);
}

// The worker writes its last changes to the server, so it stops first.
export async function stopLocalProcesses(
  replacing?: LocalServer,
): Promise<{ worker: boolean; server: boolean }> {
  const client = localClient();
  const worker = await isRunning(client);

  if (worker) {
    await stopWorker(client);
  }

  return {
    worker,
    server: await stopLocalServer(
      resolvePaths(),
      replacing && { pid: replacing.pid, workerId: await machineWorkerId() },
    ),
  };
}

export function newServerName(name: string, servers: Servers): string {
  const valid = validateServerName(name);

  if (!valid.ok) {
    throw new Error(valid.error);
  }

  if (Object.hasOwn(servers, valid.value)) {
    throw new Error(
      `server "${valid.value}" already exists (${servers[valid.value]?.ssh}); switch to it with openmill server use ${valid.value}, or remove it first`,
    );
  }

  return valid.value;
}

export function requireServer(name: string, servers: Servers): void {
  if (name !== LOCAL_SERVER && !Object.hasOwn(servers, name)) {
    throw new Error(
      `unknown server "${name}" (expected one of: ${[LOCAL_SERVER, ...Object.keys(servers)].join(", ")})`,
    );
  }
}

export async function chooseServerName(servers: Servers): Promise<string> {
  const name = answer(
    await p.text({
      message: "What should this server be called?",
      placeholder: "homelab",
      validate: (value = "") => {
        try {
          newServerName(value, servers);

          return undefined;
        } catch (error) {
          return (error as Error).message;
        }
      },
    }),
  );

  return newServerName(name, servers);
}

export async function chooseSshTarget(): Promise<string> {
  return answer(
    await p.text({
      message: "Which SSH host runs it?",
      placeholder: "user@host",
      validate: (value = "") => (value.trim() === "" ? "must not be empty" : undefined),
    }),
  ).trim();
}

// Sets up the server over SSH and saves its profile, without switching to it. There is no spinner
// because ssh may ask about a host key on the same terminal.
export async function addServer(
  name: string,
  ssh: string,
  log: (message: string) => void,
): Promise<void> {
  const paths = resolvePaths();

  log(`connecting to ${ssh}`);

  const { status, warning } = await verifyRemoteServer({
    sshTarget: ssh,
    paths,
    clientVersion: pkg.version,
    protocolVersion: PROTOCOL_VERSION,
    workerId: await machineWorkerId(),
    interactive: isInteractive(),
    log,
  });
  const online = onlineWorkers(status.workers);

  log(
    `${ssh} is running openmill v${status.version} with ${online.length === 0 ? "no workers connected" : `connected workers: ${online.join(", ")}`}`,
  );

  if (warning) {
    warn(warning);
  }

  // Setup can take minutes, so another command may have changed the profiles.
  const { servers } = await readConfig(paths.config);

  await writeServerProfiles(paths.config, { ...servers, [newServerName(name, servers)]: { ssh } });
  log(`saved server ${name}`);
}

// The running worker keeps its server until it restarts, so it knows better than config.json.
export async function currentServer(): Promise<string> {
  const [status, config] = await Promise.all([
    workerStatus(localClient()),
    readConfig(resolvePaths().config),
  ]);

  return status?.activeServer ?? config.activeServer;
}

// Never starts a worker, which would launch queued jobs on the server it is about to leave.
async function countActiveJobs(current: string): Promise<number> {
  const client = localClient();
  const status = await workerStatus(client);

  if (!status) {
    if (current === LOCAL_SERVER && !existsSync(resolvePaths().db)) {
      return 0;
    }

    throw new Error("the local worker isn't running");
  }

  const problem = serverProblem(status);

  if (problem) {
    throw new Error(problem);
  }

  const { jobs } = await client.jobs.list({ state: ACTIVE_STATES });

  return jobs.filter((job) => job.workerId === status.workerId).length;
}

async function leavingWarning(current: string, until: string): Promise<string | undefined> {
  try {
    const count = await countActiveJobs(current);

    return count === 0
      ? undefined
      : `You have ${count} active ${count === 1 ? "job" : "jobs"} on ${current}; switching stops this worker from watching ${count === 1 ? "it" : "them"} until ${until}.`;
  } catch (error) {
    // Leaving a server that is gone has to stay possible.
    return `Couldn't check for active jobs on ${current}: ${(error as Error).message}. If there are any, switching stops this worker from watching them until ${until}.`;
  }
}

export interface ConfirmSwitchOptions {
  // Ask even when there is nothing to warn about.
  always?: boolean;
  // Switch without asking, but still warn.
  force?: boolean;
  until?: string;
}

export async function confirmSwitch(
  current: string,
  target: string,
  { always = false, force = false, until = "you switch back" }: ConfirmSwitchOptions = {},
): Promise<boolean> {
  if (target === current) {
    return true;
  }

  const warning = await leavingWarning(current, until);

  if (warning) {
    warn(warning);
  }

  if (force || (!warning && !always)) {
    return true;
  }

  if (!isInteractive()) {
    throw new Error(`still on ${current}; pass --force to switch to ${target} anyway`);
  }

  return answer(await p.confirm({ message: `Switch to ${target}?`, initialValue: !warning }));
}

// Saves the active server and restarts the local worker on it.
export async function switchServer(target: string): Promise<Client> {
  const paths = resolvePaths();
  const { activeServer: previous } = await readConfig(paths.config);

  // Saved before the restart, so a worker that another command starts meanwhile uses it too.
  await setActiveServer(paths.config, target);

  try {
    const client = localClient();

    await spin("stopping the openmill worker", async () => {
      if (await isRunning(client)) {
        await stopWorker(client);
      }

      // A daemon from before the split runs jobs itself. A newer server can keep running, since
      // other machines may use it.
      if ((await localServer())?.protocolVersion === null) {
        await stopLocalServer(paths);
      }
    });

    return await connect();
  } catch (error) {
    await setActiveServer(paths.config, previous);
    throw error;
  }
}
