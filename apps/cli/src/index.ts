#!/usr/bin/env node
import * as p from "@clack/prompts";
import { Command } from "commander";
import pkg from "../package.json" with { type: "json" };
import { addCommand } from "./commands/add/index.ts";
import { adoptCommand } from "./commands/adopt.ts";
import { cancelCommand } from "./commands/cancel.ts";
import { configCommand } from "./commands/config/index.ts";
import { doctorCommand } from "./commands/doctor.ts";
import { installCommand } from "./commands/install.ts";
import { lsCommand } from "./commands/ls.ts";
import { openCommand } from "./commands/open.ts";
import { promptCommand } from "./commands/prompt.ts";
import { pruneCommand } from "./commands/prune.ts";
import { requeueCommand } from "./commands/requeue.ts";
import { runnerCommand } from "./commands/runner.ts";
import { serverCommand } from "./commands/server.ts";
import { showCommand } from "./commands/show.ts";
import { uninstallCommand } from "./commands/uninstall.ts";
import { updateCommand } from "./commands/update.ts";
import { watchCommand } from "./commands/watch/index.ts";
import { Cancelled, fail } from "./lib/ui.ts";

const program = new Command()
  .name("openmill")
  .description(pkg.description)
  .version(pkg.version, "-v, --version")
  .addCommand(addCommand())
  .addCommand(adoptCommand())
  .addCommand(lsCommand())
  .addCommand(watchCommand())
  .addCommand(showCommand())
  .addCommand(openCommand())
  .addCommand(cancelCommand())
  .addCommand(requeueCommand())
  .addCommand(pruneCommand())
  .addCommand(configCommand())
  .addCommand(promptCommand())
  .addCommand(runnerCommand())
  .addCommand(serverCommand())
  .addCommand(installCommand())
  .addCommand(doctorCommand())
  .addCommand(updateCommand())
  .addCommand(uninstallCommand());

try {
  await program.parseAsync();
} catch (error) {
  if (error instanceof Cancelled) {
    p.cancel("Cancelled");
  } else {
    fail((error as Error).message);
  }

  process.exitCode = 1;
}
