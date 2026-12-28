import {
  CONFIG_KEYS,
  REPO_CONFIG_KEYS,
  isConfigKey,
  isRepoConfigKey,
  unknownConfigKey,
} from "@openmill/core";
import { Command } from "commander";
import pc from "picocolors";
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
  keyState,
  saveValue,
  unsetKey,
} from "./interactive.ts";

const REPO_HELP = "the repo whose overrides to use";
const SETTINGS_HELP = `
A repo inherits every key it doesn't set. A repo with another runner doesn't inherit the global
agent, model, or effort, and one with another agent doesn't inherit the global model or effort.

Setting agent, model, or effort to "default" saves null, which clears the inherited value.
unset removes the key, so the repo inherits it again.

Changing the runner or agent also removes the settings saved for the old one, so set them in the
order runner, agent, model, effort. Change the global runner with openmill runner.
`;
const KEYS_HELP = `${CONFIG_KEYS.join(", ")}; with --repo: ${REPO_CONFIG_KEYS.join(", ")}`;

export function configCommand(): Command {
  const config = new Command("config")
    .description("read and write config.json")
    .option("--repo <path>", REPO_HELP)
    .configureHelp({ showGlobalOptions: true })
    .addHelpText("after", SETTINGS_HELP)
    .action(async (options: RepoOption) => {
      if (!isInteractive()) {
        config.help({ error: true });
      }

      await interactive(options.repo, editKeys);
    });

  config
    .command("get")
    .description("print a value, after inheritance with --repo")
    .argument("<key>", `runner, ${KEYS_HELP}`)
    .action(async (key: string, _options: unknown, command: Command) => {
      const { config: values, repo } = await (
        await connect()
      ).config.get(repoPath(command.optsWithGlobals()));

      if (repo && isRepoConfigKey(key)) {
        console.log(String(repo.resolved[key] ?? ""));
      } else if (!repo && (key === "runner" || isConfigKey(key))) {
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
          await saveValue(await connect(), key, value, repoPath(options));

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
        await saveValue(await connect(), key, undefined, repoPath(options));

        return;
      }

      if (!isInteractive()) {
        throw new Error("usage: openmill config unset <key> [--repo <path>]");
      }

      await interactive(options.repo, unsetKey);
    });

  config
    .command("list")
    .description("print every value and where it comes from")
    .action(async (_options: unknown, command: Command) => {
      const snapshot = await (await connect()).config.get(repoPath(command.optsWithGlobals()));
      const { config: values, repo } = snapshot;

      if (!repo) {
        console.log(
          table(
            ["KEY", "VALUE"],
            (["runner", ...CONFIG_KEYS] as const).map((key) => [
              key,
              display(values[key], NOT_SET),
            ]),
          ),
        );

        return;
      }

      console.log(pc.dim(repo.path));
      console.log(
        table(
          ["KEY", "VALUE", "FROM"],
          REPO_CONFIG_KEYS.map((key) => {
            const { value, overridden, from } = keyState(snapshot, key);

            return [
              key,
              display(value, key === "rex_worktree_setup" ? NOT_SET : "(default)"),
              overridden ? from : pc.dim(from),
            ];
          }),
        ),
      );
    });

  return config;
}
