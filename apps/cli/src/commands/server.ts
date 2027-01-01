import { resolvePaths } from "@openmill/core";
import { runStateServerForeground } from "@openmill/server";
import type { Client } from "@openmill/server/client";
import { Command } from "commander";
import pc from "picocolors";
import pkg from "../../package.json" with { type: "json" };
import { isRunning, localClient, stopServer } from "../lib/connect.ts";
import { spin } from "../lib/ui.ts";

async function runningClient(): Promise<Client | undefined> {
  const client = localClient();

  if (await isRunning(client)) {
    return client;
  }

  console.log(pc.dim("not running"));

  return undefined;
}

export function serverCommand(): Command {
  const server = new Command("server").description("manage the background server");

  server.command("status").action(async () => {
    const client = await runningClient();

    if (!client) {
      return;
    }

    const status = await client.status();

    console.log(
      `${pc.green("running")} ${status.version} (pid ${status.pid}), ${status.running} running jobs, ${status.queued} queued`,
    );
    console.log(pc.dim(`socket ${resolvePaths().workerSocket}`));
  });

  server.command("stop").action(async () => {
    const client = await runningClient();

    if (!client) {
      return;
    }

    await spin("stopping the server", () => stopServer(client));
    console.log("stopped");
  });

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
