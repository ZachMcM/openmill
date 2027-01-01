import { existsSync } from "node:fs";
import { LOCAL_SERVER, resolvePaths } from "@openmill/core";
import { runWorkerForeground } from "@openmill/worker";
import { readConfig, readOrCreateWorkerId, resolveWorkerName } from "@openmill/worker/config";
import { Command } from "commander";
import pc from "picocolors";
import pkg from "../../package.json" with { type: "json" };
import { localClient, stopWorker, workerStatus } from "../lib/connect.ts";
import { formatFields } from "../lib/output.ts";
import { serverLabel } from "../lib/servers.ts";
import { spin } from "../lib/ui.ts";

async function showStatus(): Promise<void> {
  const paths = resolvePaths();
  const config = await readConfig(paths.config);
  const status = await workerStatus(localClient());
  const fields: Array<[string, string]> = status
    ? [
        ["worker", pc.green("running")],
        ["version", status.version],
        ["pid", String(status.pid)],
        ["name", status.workerName],
        ["id", status.workerId],
        ["server", serverLabel(status.activeServer, config.servers)],
      ]
    : [
        ["worker", pc.dim("not running")],
        ["name", resolveWorkerName(config)],
        // The first worker to start creates it.
        ["id", existsSync(paths.workerId) ? await readOrCreateWorkerId(paths.workerId) : "-"],
        ["server", serverLabel(config.activeServer, config.servers)],
      ];

  if (status?.tunnel) {
    const { state, lastError } = status.tunnel;

    fields.push([
      "tunnel",
      state === "connected" ? state : `${pc.yellow(state)}${lastError ? ` (${lastError})` : ""}`,
    ]);
  }

  fields.push(["socket", paths.workerSocket], ["log", paths.workerLog]);
  console.log(formatFields(fields));
}

async function stop(): Promise<void> {
  const client = localClient();
  const status = await workerStatus(client);

  if (!status) {
    console.log(pc.dim("not running"));

    return;
  }

  await spin("stopping the worker", () => stopWorker(client));
  console.log(
    status.activeServer === LOCAL_SERVER
      ? "stopped"
      : `stopped; server ${status.activeServer} was left alone`,
  );
}

export function workerCommand(): Command {
  const worker = new Command("worker").description("manage the worker that runs jobs here");

  worker
    .command("status")
    .description("show the local worker and its connection to the server")
    .action(showStatus);

  worker
    .command("stop")
    .description("stop the local worker and leave a remote server running")
    .action(stop);

  worker
    .command("run", { hidden: true })
    .description("run the local worker in the foreground")
    .action(async () => {
      await runWorkerForeground({
        version: pkg.version,
        log: (message) => console.error(message),
      });
    });

  return worker;
}
