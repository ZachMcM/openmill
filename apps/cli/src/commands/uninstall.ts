import { readlink, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import * as p from "@clack/prompts";
import { SKILL_TARGETS, resolvePaths, type Paths } from "@openmill/core";
import { readConfig } from "@openmill/server/config";
import { Command } from "commander";
import pc from "picocolors";
import { localClient, serverStatus, stopServer } from "../lib/connect.ts";
import { uninstallVerifySkill } from "../lib/skills.ts";
import { answer, handleCancel, step } from "../lib/ui.ts";
import { isInside } from "../lib/versions.ts";

interface UninstallOptions {
  yes: boolean;
  purge: boolean;
}

async function removeLauncher(paths: Paths): Promise<void> {
  const launcher = join(homedir(), ".local", "bin", "openmill");
  const target = await readlink(launcher).catch(() => undefined);

  if (target !== undefined && isInside(resolve(dirname(launcher), target), paths.home)) {
    await rm(launcher, { force: true });
  }

  for (const dir of ["versions", "current", "bin"]) {
    await rm(join(paths.home, dir), { recursive: true, force: true });
  }
}

async function uninstall(options: UninstallOptions): Promise<void> {
  const paths = resolvePaths();

  p.intro(pc.inverse(" openmill uninstall "));

  try {
    await step("Stopping the server", async () => {
      const client = localClient();

      if (!(await serverStatus(client))) {
        return "not running";
      }

      await stopServer(client);
    });

    const { skills } = await readConfig(paths.config);

    let conflicts: string[] = [];

    await step("Removing the openmill-verify skill", async () => {
      conflicts = await uninstallVerifySkill({ targets: skills?.targets ?? SKILL_TARGETS });
    });

    for (const path of conflicts) {
      p.log.warn(`Kept ${path}: openmill didn't create it.`);
    }

    await rm(paths.notifierApp, { recursive: true, force: true });
    await rm(paths.notifierAppHash, { force: true });
    await step("Removing the openmill launcher", async () => {
      await removeLauncher(paths);
    });

    if (options.purge) {
      const purge =
        options.yes ||
        (Boolean(process.stdin.isTTY) &&
          answer(
            await p.confirm({
              message: `Delete ${paths.home}? This removes every job, log, and config value.`,
              initialValue: false,
            }),
          ));

      if (!purge) {
        p.log.warn(`Kept ${paths.home}. Pass --yes with --purge to delete it without a prompt.`);
      } else {
        await step(`Deleting ${paths.home}`, async () => {
          await rm(paths.home, { recursive: true, force: true });
        });
      }
    }

    p.outro("openmill is uninstalled");
  } catch (error) {
    handleCancel(error, "Uninstall cancelled");
  }
}

export function uninstallCommand(): Command {
  return new Command("uninstall")
    .description("remove the openmill-verify skill, the notifier app, and the openmill launcher")
    .option("--purge", "also delete the openmill home directory", false)
    .option("-y, --yes", "don't ask before deleting", false)
    .action(uninstall);
}
