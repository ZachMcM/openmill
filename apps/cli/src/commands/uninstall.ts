import { readlink, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import * as p from "@clack/prompts";
import { resolvePaths, type Paths } from "@openmill/core";
import { findLiveDaemonOwner, stopLegacyDaemon } from "@openmill/worker";
import { Command } from "commander";
import pc from "picocolors";
import { localClient, stopWorker, workerStatus } from "../lib/connect.ts";
import { uninstallSkills } from "../lib/skill.ts";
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
    await step("Stopping the worker", async () => {
      const client = localClient();
      const running = Boolean(await workerStatus(client));

      if (running) {
        await stopWorker(client);
      }

      const stoppedLegacy = await stopLegacyDaemon(paths, () => {}, {
        rejectStateServer: options.purge,
      });

      if (options.purge) {
        const owner = findLiveDaemonOwner(paths);

        if (owner) {
          throw new Error(
            `an ${owner.label} (pid ${owner.pid}) is still running; stop it before running uninstall --purge`,
          );
        }
      }

      if (!running && !stoppedLegacy) {
        return "not running";
      }
    });

    for (const { path, result } of await uninstallSkills(paths)) {
      if (result === "removed") {
        p.log.info(`Removed the openmill skill from ${path}`);
      } else if (result === "unmanaged") {
        p.log.warn(`Kept ${path} because you changed it`);
      }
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
    .description("remove the notifier app and the openmill launcher")
    .option("--purge", "also delete the openmill home directory", false)
    .option("-y, --yes", "don't ask before deleting", false)
    .action(uninstall);
}
