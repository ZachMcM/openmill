import {
  CONFIG_KEYS,
  REPO_CONFIG_KEYS,
  isConfigKey,
  isRepoConfigKey,
  isRepoOnlyKey,
  unknownConfigKey,
} from "@openmill/core";
import { Command } from "commander";
import pc from "picocolors";
import { warnConfiguredAgent } from "../../lib/agent-warnings.ts";
import { repoPath, type RepoOption } from "../../lib/config-prompts.ts";
import { connect } from "../../lib/connect.ts";
import { table } from "../../lib/output.ts";
import { isInteractive } from "../../lib/ui.ts";
import {
  NOT_SET,
  display,
  editKey,
  editKeys,
  interactive,
  setConfigValue,
  unsetKey,
} from "./interactive.ts";

const REPO_HELP = "the repo whose overrides to use";
const KEYS_HELP = `${CONFIG_KEYS.join(", ")}; with --repo: ${REPO_CONFIG_KEYS.join(", ")}`;

export function configCommand(): Command {
  const config = new Command("config")
    .description("read and write config.json")
    .option("--repo <path>", REPO_HELP)
    .configureHelp({ showGlobalOptions: true })
    .action(async (options: RepoOption) => {
      if (!isInteractive()) {
        config.help({ error: true });
      }

      await interactive(options.repo, editKeys);
    });

  config
    .command("get")
    .argument("<key>", KEYS_HELP)
    .action(async (key: string, _options: unknown, command: Command) => {
      const { config: values, repo } = await (
        await connect()
      ).config.get(repoPath(command.optsWithGlobals()));

      if (repo && isRepoConfigKey(key)) {
        console.log(String(repo.resolved[key] ?? ""));
      } else if (!repo && isConfigKey(key)) {
        console.log(String(values[key] ?? ""));
      } else {
        throw new Error(unknownConfigKey(key));
      }
    });

  config
    .command("set")
    .description("set a value, or pick keys and values interactively")
    .argument("[key]", KEYS_HELP)
    .argument("[value]")
    .action(
      async (
        key: string | undefined,
        value: string | undefined,
        _options: unknown,
        command: Command,
      ) => {
        const options = command.optsWithGlobals<RepoOption>();

        if (key !== undefined && value !== undefined) {
          const client = await connect();
          const repo = repoPath(options);

          await setConfigValue(client, key, value, repo);

          if (key === "agent" || key === "runner") {
            await warnConfiguredAgent(await client.config.get(repo));
          }

          return;
        }

        if (!isInteractive()) {
          throw new Error("usage: openmill config set <key> <value> [--repo <path>]");
        }

        await interactive(options.repo, (client, scope) =>
          key === undefined ? editKeys(client, scope) : editKey(client, scope, key),
        );
      },
    );

  config
    .command("unset")
    .description("remove a value and go back to the default, if it has one")
    .argument("[key]", KEYS_HELP)
    .action(async (key: string | undefined, _options: unknown, command: Command) => {
      const options = command.optsWithGlobals<RepoOption>();

      if (key !== undefined) {
        await (await connect()).config.unset(key, repoPath(options));

        return;
      }

      if (!isInteractive()) {
        throw new Error("usage: openmill config unset <key> [--repo <path>]");
      }

      await interactive(options.repo, unsetKey);
    });

  config.command("list").action(async (_options: unknown, command: Command) => {
    const { config: values, repo } = await (
      await connect()
    ).config.get(repoPath(command.optsWithGlobals()));

    if (!repo) {
      console.log(
        table(
          ["KEY", "VALUE"],
          CONFIG_KEYS.map((key) => [key, display(values[key], NOT_SET)]),
        ),
      );

      return;
    }

    console.log(pc.dim(repo.path));
    console.log(
      table(
        ["KEY", "VALUE", "FROM"],
        REPO_CONFIG_KEYS.map((key) => [
          key,
          display(repo.resolved[key], key === "rex_worktree_setup" ? NOT_SET : "(default)"),
          key in repo.overrides ? "repo" : pc.dim(isRepoOnlyKey(key) ? "" : "global"),
        ]),
      ),
    );
  });

  return config;
}
