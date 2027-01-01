import { resolvePaths } from "@openmill/core";
import { runStateServerForeground } from "@openmill/server";
import { Command } from "commander";
import pc from "picocolors";
import pkg from "../../package.json" with { type: "json" };
import {
  isRunning,
  legacyDaemonStatus,
  localClient,
  stopLegacyServer,
  stopServer,
} from "../lib/connect.ts";
import { spin } from "../lib/ui.ts";

export function serverCommand(): Command {
  const server = new Command("server").description("manage the background server");

  server.command("status").action(async () => {
    const client = localClient();
    const paths = resolvePaths();

    if (await isRunning(client)) {
      const status = await client.status();

      console.log(
        `${pc.green("running")} ${status.version} (pid ${status.pid}), ${status.running} running jobs, ${status.queued} queued`,
      );
      console.log(pc.dim(`socket ${paths.workerSocket}`));

      return;
    }

    const legacy = await legacyDaemonStatus();

    if (legacy.kind === "legacy") {
      console.log(
        `${pc.yellow("legacy daemon running")} ${legacy.version ?? ""}${legacy.pid ? ` (pid ${legacy.pid})` : ""}; run openmill server stop or any command to upgrade`,
      );
      console.log(pc.dim(`socket ${paths.socket}`));

      return;
    }

    console.log(pc.dim("not running"));
  });

  server.command("stop").action(async () => {
    const client = localClient();
    const workerRunning = await isRunning(client);
    const legacyRunning = (await legacyDaemonStatus()).kind === "legacy";

    if (!workerRunning && !legacyRunning) {
      console.log(pc.dim("not running"));

      return;
    }

    await spin("stopping the server", async () => {
      if (workerRunning) {
        await stopServer(client);
      }

      if (legacyRunning) {
        await stopLegacyServer();
      }
    });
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
