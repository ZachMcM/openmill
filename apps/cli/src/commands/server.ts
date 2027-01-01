import * as p from "@clack/prompts";
import {
  LOCAL_SERVER,
  resolvePaths,
  type StateServerStatus,
  type WorkerPresence,
} from "@openmill/core";
import { runStateServerForeground } from "@openmill/server";
import { createStateClient, type Client } from "@openmill/server/client";
import { readConfig, writeServerProfiles } from "@openmill/server/config";
import { Command } from "commander";
import pc from "picocolors";
import pkg from "../../package.json" with { type: "json" };
import {
  connect,
  legacyDaemonStatus,
  localClient,
  stopLegacyServer,
  stopWorker,
  waitFor,
  workerStatus,
} from "../lib/connect.ts";
import { formatFields, table } from "../lib/output.ts";
import {
  addServer,
  chooseServerName,
  chooseSshTarget,
  confirmSwitch,
  newServerName,
  onlineWorkers,
  requireServer,
  serverLabel,
  serverProblem,
  switchServer,
} from "../lib/servers.ts";
import { answer, isInteractive, spin, warn } from "../lib/ui.ts";

interface ForceOption {
  force: boolean;
}

const FORCE_HELP = "don't ask for confirmation";

// The running worker keeps its server until it restarts, so it knows better than config.json.
async function currentServer(): Promise<string> {
  const [status, config] = await Promise.all([
    workerStatus(localClient()),
    readConfig(resolvePaths().config),
  ]);

  return status?.activeServer ?? config.activeServer;
}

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

    if (status.tunnel?.serverWarning) {
      warn(status.tunnel.serverWarning);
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

  const daemon = await legacyDaemonStatus();

  switch (daemon.kind) {
    case "none":
      console.log(serverFields(LOCAL_SERVER, notRunning));
      break;
    case "legacy":
      console.log(
        `${pc.yellow("legacy daemon running")} ${daemon.version ?? ""}${daemon.pid ? ` (pid ${daemon.pid})` : ""}; run openmill server stop or any command to upgrade`,
      );
      console.log(pc.dim(`socket ${paths.socket}`));
      break;
    case "state-server":
      console.log(
        serverFields(
          "this machine, shared with other machines",
          pc.green("running"),
          await createStateClient({ socketPath: paths.socket }).status(),
        ),
      );
      break;
  }
}

async function confirmStop(server: string, others: string[], force: boolean): Promise<boolean> {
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
    throw new Error("pass --force to stop it anyway");
  }

  return answer(await p.confirm({ message: `Stop ${server}?`, initialValue: false }));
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
  const client = localClient();
  const workerRunning = (await workerStatus(client)) !== undefined;
  const daemon = await legacyDaemonStatus();

  if (!workerRunning && daemon.kind === "none") {
    console.log(pc.dim("not running"));

    return;
  }

  const shared =
    daemon.kind === "state-server"
      ? createStateClient({ socketPath: resolvePaths().socket })
      : undefined;

  if (
    shared &&
    !(await confirmStop("this server", onlineWorkers((await shared.status()).workers), force))
  ) {
    p.cancel("The server is still running");

    return;
  }

  await spin("stopping the server", async () => {
    if (workerRunning) {
      await stopWorker(client);
    }

    await stopLegacyServer();

    if (shared) {
      await shared.shutdown();

      if (!(await waitFor(async () => (await legacyDaemonStatus()).kind === "none"))) {
        throw new Error("the openmill server didn't stop");
      }
    }
  });
  console.log("stopped");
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
    .action(async () => {
      await runStateServerForeground({
        version: pkg.version,
        log: (message) => console.error(message),
      });
    });

  return server;
}
