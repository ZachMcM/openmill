import * as p from "@clack/prompts";
import {
  LOCAL_SERVER,
  onlineWorkers,
  resolvePaths,
  type StateServerStatus,
  type WorkerPresence,
} from "@openmill/core";
import { runStateServerForeground, type LocalMigration } from "@openmill/server";
import { createStateClient } from "@openmill/server/client";
import { resolveRepoId } from "@openmill/worker";
import type { Client } from "@openmill/worker/client";
import {
  readConfig,
  readOrCreateWorkerId,
  resolveWorkerName,
  writeServerProfiles,
} from "@openmill/worker/config";
import { Command } from "commander";
import pc from "picocolors";
import pkg from "../../package.json" with { type: "json" };
import {
  connect,
  localClient,
  localServer,
  stopWorker,
  waitFor,
  workerStatus,
} from "../lib/connect.ts";
import { formatFields, table } from "../lib/output.ts";
import {
  addServer,
  chooseServerName,
  chooseSshTarget,
  confirmStop,
  confirmStopLocal,
  confirmSwitch,
  currentServer,
  newServerName,
  requireServer,
  serverLabel,
  serverProblem,
  stopLocalProcesses,
  switchServer,
} from "../lib/servers.ts";
import { isInteractive, spin, warn } from "../lib/ui.ts";

interface ForceOption {
  force: boolean;
}

const FORCE_HELP = "don't ask for confirmation";

async function reportSwitch(client: Client, name: string): Promise<void> {
  const problem = serverProblem(await client.status());

  console.log(`using server ${pc.bold(name)}`);

  if (problem) {
    warn(`not connected yet: ${problem}. The worker keeps trying.`);
  }
}

async function add(
  nameArg: string | undefined,
  sshArg: string | undefined,
  { yes }: { yes: boolean },
): Promise<void> {
  const { servers } = await readConfig(resolvePaths().config);
  const interactive = isInteractive();

  if (!interactive && (nameArg === undefined || sshArg === undefined)) {
    throw new Error("usage: openmill server add <name> <ssh> [--yes]");
  }

  const name =
    nameArg === undefined ? await chooseServerName(servers) : newServerName(nameArg, servers);
  const ssh = sshArg === undefined ? await chooseSshTarget() : sshArg.trim();

  if (ssh === "") {
    throw new Error("the SSH target must not be empty");
  }

  await addServer(name, ssh, (message) => console.log(pc.dim(message)));

  const canSwitch = yes || interactive;

  if (
    canSwitch &&
    (await confirmSwitch(await currentServer(), name, { always: true, force: yes }))
  ) {
    await reportSwitch(await switchServer(name), name);
  } else {
    console.log(`switch to it with ${pc.bold(`openmill server use ${name}`)}`);
  }
}

async function list(): Promise<void> {
  const { activeServer, servers } = await readConfig(resolvePaths().config);
  const rows = [
    [LOCAL_SERVER, "this machine"],
    ...Object.entries(servers).map(([name, { ssh }]) => [name, ssh]),
  ] as Array<[string, string]>;

  console.log(
    table(
      ["NAME", "TARGET", "ACTIVE"],
      rows.map(([name, target]) =>
        name === activeServer ? [pc.green(pc.bold(name)), target, pc.green("yes")] : [name, target],
      ),
    ),
  );
}

async function use(name: string, { force }: ForceOption): Promise<void> {
  const { activeServer, servers } = await readConfig(resolvePaths().config);

  requireServer(name, servers);

  const current = await currentServer();

  // After a hand edit to config.json, the worker can still be on another server.
  if (name === activeServer && name === current) {
    console.log(`already using server ${pc.bold(name)}`);

    return;
  }

  if (!(await confirmSwitch(current, name, { force }))) {
    p.cancel(`Still using ${current}`);

    return;
  }

  await reportSwitch(await switchServer(name), name);
}

function serverFields(
  server: string,
  connection: string,
  status?: Pick<StateServerStatus, "running" | "queued" | "workers"> & { version: string | null },
): string {
  const workers = (status?.workers ?? []).map(({ name, online }: WorkerPresence) =>
    online ? `${name} (online)` : pc.dim(`${name} (offline)`),
  );

  return formatFields([
    ["server", server],
    ["connection", connection],
    ...(status
      ? ([
          ["version", status.version ?? "-"],
          ["jobs", `${status.running} running, ${status.queued} queued`],
          ["workers", workers.join(", ") || "-"],
        ] as const)
      : []),
  ]);
}

async function showStatus(): Promise<void> {
  const paths = resolvePaths();
  const { activeServer, servers } = await readConfig(paths.config);
  const status = await workerStatus(localClient());

  if (status) {
    const problem = serverProblem(status);

    console.log(
      serverFields(
        serverLabel(status.activeServer, servers),
        problem ? `${pc.yellow("reconnecting")} (${problem})` : pc.green("connected"),
        // Without the server, the worker only knows about its own jobs.
        problem ? undefined : { ...status, version: status.serverVersion },
      ),
    );

    if (status.serverWarning) {
      warn(status.serverWarning);
    }

    if (status.activeServer !== activeServer) {
      warn(`config.json names server ${activeServer}; run openmill server use ${activeServer}`);
    }

    return;
  }

  const notRunning = pc.dim("not running");

  if (activeServer !== LOCAL_SERVER) {
    console.log(serverFields(serverLabel(activeServer, servers), notRunning));
    console.log(pc.dim("the local worker isn't running, so the remote server wasn't checked"));

    return;
  }

  const server = await localServer();

  if (!server) {
    console.log(serverFields(LOCAL_SERVER, notRunning));
  } else if (server.protocolVersion === null) {
    console.log(
      `${pc.yellow("legacy daemon running")} ${server.version}${server.pid ? ` (pid ${server.pid})` : ""}; run openmill server stop or any command to upgrade`,
    );
    console.log(pc.dim(`socket ${paths.socket}`));
  } else {
    console.log(
      serverFields(
        "local (this machine)",
        pc.green("running"),
        await createStateClient({ socketPath: paths.socket }).status(),
      ),
    );
  }
}

async function stopRemote(force: boolean): Promise<void> {
  // Only a worker has a tunnel to the server, so this starts one if needed.
  const client = await connect();
  const status = await client.status();
  const problem = serverProblem(status);
  const name = status.activeServer;

  if (problem) {
    throw new Error(`can't stop server "${name}": ${problem}`);
  }

  if (!(await confirmStop(name, onlineWorkers(status.workers, status.workerId), force))) {
    p.cancel(`${name} is still running`);

    return;
  }

  await spin(`stopping ${name}`, async () => {
    await client.server.shutdown();

    if (!(await waitFor(async () => (await client.status()).serverVersion === null))) {
      throw new Error(`server "${name}" didn't stop`);
    }

    // A running worker would keep a tunnel to a server that is gone.
    await stopWorker(client);
  });
  console.log(`stopped ${name} and the local worker; the next command starts both again`);
}

async function stopLocal(force: boolean): Promise<void> {
  const workerRunning = (await workerStatus(localClient())) !== undefined;

  if (!workerRunning && !(await localServer())) {
    console.log(pc.dim("not running"));

    return;
  }

  if (!(await confirmStopLocal(force))) {
    p.cancel("The server is still running");

    return;
  }

  await spin("stopping the server", () => stopLocalProcesses());
  console.log("stopped the local server and worker; the next command starts both again");
}

async function remove(name: string, { force }: ForceOption): Promise<void> {
  const paths = resolvePaths();
  const { activeServer, servers } = await readConfig(paths.config);

  if (name === LOCAL_SERVER) {
    throw new Error("`local` is built-in and can't be removed");
  }

  requireServer(name, servers);

  const ssh = servers[name]?.ssh;

  const current = await currentServer();

  if (name === activeServer || name === current) {
    const until = "you add it again";

    if (!(await confirmSwitch(current, LOCAL_SERVER, { force, until }))) {
      p.cancel(`Kept ${name}`);

      return;
    }

    await reportSwitch(await switchServer(LOCAL_SERVER), LOCAL_SERVER);
  }

  const { [name]: _removed, ...kept } = (await readConfig(paths.config)).servers;

  await writeServerProfiles(paths.config, kept);
  console.log(`removed server ${pc.bold(name)}`);
  console.log(pc.dim(`its jobs and data are still on ${ssh}, and the server may still be running`));
}

async function localMigration(): Promise<LocalMigration> {
  const paths = resolvePaths();

  return {
    workerId: await readOrCreateWorkerId(paths.workerId),
    workerName: resolveWorkerName(await readConfig(paths.config)),
    resolveRepoId,
  };
}

export function serverCommand(): Command {
  const server = new Command("server").description(
    "manage the servers that keep track of jobs, here or over SSH",
  );

  server
    .command("add")
    .description("set up a server on another machine over SSH")
    .argument("[name]", "what to call it")
    .argument("[ssh]", "SSH target, like user@host")
    .option("-y, --yes", "switch to it without asking", false)
    .action(add);

  server.command("ls").description("list servers").action(list);

  server
    .command("use")
    .description("switch to another server")
    .argument("<name>", `${LOCAL_SERVER}, or a server you added`)
    .option("--force", FORCE_HELP, false)
    .action(use);

  server
    .command("status")
    .description("show the active server, its jobs, and its workers")
    .action(showStatus);

  server
    .command("stop")
    .description("stop the active server")
    .option("--force", FORCE_HELP, false)
    .action(async ({ force }: ForceOption) => {
      await ((await currentServer()) === LOCAL_SERVER ? stopLocal(force) : stopRemote(force));
    });

  server
    .command("remove")
    .description("forget a server, without deleting anything on it")
    .argument("<name>")
    .option("--force", FORCE_HELP, false)
    .action(remove);

  server
    .command("run", { hidden: true })
    .description("run the state server in the foreground")
    // Only for a machine's own server. One started over SSH has no git to look up repo IDs with.
    .option("--migrate-local", "claim jobs from before workers existed for this machine", false)
    .action(async ({ migrateLocal }: { migrateLocal: boolean }) => {
      await runStateServerForeground({
        version: pkg.version,
        migration: migrateLocal ? await localMigration() : undefined,
        log: (message) => console.error(message),
      });
    });

  return server;
}
