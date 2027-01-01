import { runWorkerForeground } from "@openmill/server";
import { Command } from "commander";
import pkg from "../../package.json" with { type: "json" };

export function workerCommand(): Command {
  const worker = new Command("worker").description("manage the local worker");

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
