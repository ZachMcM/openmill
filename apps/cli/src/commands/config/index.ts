import {
  CONFIG_KEYS,
  CLEARABLE_KEYS,
  RUNNERS,
  isClearableKey,
  REPO_CONFIG_KEYS,
  isConfigKey,
  isRepoConfigKey,
  unknownConfigKey,
} from "@openmill/core";
import { Command, Option } from "commander";
import pc from "picocolors";
import { readConfigSnapshot, repoPath, type RepoOption } from "../../lib/config-prompts.ts";
import { table } from "../../lib/output.ts";
import { isInteractive } from "../../lib/ui.ts";
import {
  NOT_SET,
  display,
  editKey,
  editKeys,
  interactive,
  keyState,
  keysFor,
  saveValue,
  unsetKey,
} from "./interactive.ts";

const REPO_HELP = "the repo whose overrides to use";
const SETTINGS_HELP = `
A repo inherits every key it doesn't set, except that a repo with another agent doesn't inherit the
global model or effort.

Setting agent, model, or effort to "default" saves null, which clears the inherited value.
unset removes the key, so the repo inherits it again.

Changing the agent also removes the model and effort saved for the old one, so set the agent first.
Change the global runner with openmill runner.
`;

function canonicalKey(key: string) {
  if (key !== "rex_worktree_setup") return key;

  console.error("rex_worktree_setup is deprecated, use worktree_setup");

  return "worktree_setup";
}

const KEYS_HELP = `${CLEARABLE_KEYS.join(", ")}, ${CONFIG_KEYS.join(", ")}; with --repo: ${REPO_CONFIG_KEYS.join(", ")}`;

export function configCommand(): Command {
  const config = new Command("config")
    .description("read and write config.json")
    .option("--repo <path>", REPO_HELP)
    .addOption(
      new Option("--runner <name>", "runner whose agent, model and effort to edit").choices(
        RUNNERS,
      ),
    )
    .configureHelp({ showGlobalOptions: true })
    .addHelpText("after", SETTINGS_HELP)
    .action(async (options: RepoOption) => {
      if (!isInteractive()) {
        config.help({ error: true });
      }

      await interactive(options, editKeys);
    });

  config
    .command("get")
    .description("print a value, after inheritance with --repo")
    .argument("<key>", `runner, ${KEYS_HELP}`)
    .action(async (key: string, _options: unknown, command: Command) => {
      const options = command.optsWithGlobals<RepoOption>();
      const snapshot = await readConfigSnapshot(repoPath(options), options.runner);
      const { config: values, repo } = snapshot;

      key = canonicalKey(key);

      if (isClearableKey(key)) {
        console.log(String(keyState(snapshot, key).value ?? ""));

        return;
      }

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
          await saveValue(canonicalKey(key), value, repoPath(options), options.runner);

          return;
        }

        if (!isInteractive()) {
          throw new Error("usage: openmill config set <key> <value> [--repo <path>]");
        }

        await interactive(options, (scope) =>
          key === undefined ? editKeys(scope) : editKey(scope, canonicalKey(key)),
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
        await saveValue(canonicalKey(key), undefined, repoPath(options), options.runner);

        return;
      }

      if (!isInteractive()) {
        throw new Error("usage: openmill config unset <key> [--repo <path>]");
      }

      await interactive(options, unsetKey);
    });

  config
    .command("list")
    .description("print every value and where it comes from")
    .action(async (_options: unknown, command: Command) => {
      const options = command.optsWithGlobals<RepoOption>();
      const snapshot = await readConfigSnapshot(repoPath(options), options.runner);
      const { repo, runner } = snapshot;

      if (repo) console.log(pc.dim(repo.path));

      console.log(pc.dim("Settings for " + runner));
      const keys = keysFor(snapshot);

      if (!repo) keys.unshift("runner");

      console.log(
        table(
          ["KEY", "VALUE", "FROM"],
          keys.map((key) => {
            const { value, overridden, from } = keyState(snapshot, key);

            return [
              key,
              display(value, !repo || key === "worktree_setup" ? NOT_SET : "(default)"),
              overridden ? from : pc.dim(from),
            ];
          }),
        ),
      );
    });

  return config;
}
