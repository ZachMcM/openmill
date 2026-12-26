import { mkdir } from "node:fs/promises";
import * as p from "@clack/prompts";
import { iconPath } from "@openmill/assets";
import {
  DEFAULT_PROMPTS,
  PROMPT_KINDS,
  RUNNER_LABELS,
  RUNNERS,
  resolvePaths,
  type Config,
  type Paths,
  type PromptKind,
  type RunnerName,
} from "@openmill/core";
import {
  ensureConfigSchema,
  readConfig,
  writeConfigValue,
  writePromptOverride,
  writeSetupFields,
} from "@openmill/server/config";
import { Command } from "commander";
import pc from "picocolors";
import pkg from "../../package.json" with { type: "json" };
import { configValidator } from "../lib/config-prompts.ts";
import { localClient, serverStatus, stopServer } from "../lib/connect.ts";
import { editInEditor } from "../lib/editor.ts";
import { ensureMacosNotifierApp } from "../lib/macos-notifier.ts";
import { selectAgent, verifyAgent, verifyRunner } from "../lib/runners.ts";
import { hasCommand, run } from "../lib/system.ts";
import { answer, handleCancel, step } from "../lib/ui.ts";
import { meetsNodeVersion, MIN_NODE_MAJOR } from "../lib/versions.ts";

interface InstallOptions {
  yes: boolean;
  reconfigure: boolean;
}

async function checkPrerequisites(): Promise<void> {
  if (!meetsNodeVersion(process.versions.node)) {
    throw new Error(
      `openmill needs Node ${MIN_NODE_MAJOR} or later, found ${process.versions.node}`,
    );
  }

  for (const tool of ["git", "gh"]) {
    if (!(await hasCommand(tool))) {
      throw new Error(`${tool} isn't installed or isn't on PATH`);
    }
  }

  if (!(await run("gh", ["auth", "status"])).ok) {
    p.log.warn(`gh isn't signed in. Run ${pc.bold("gh auth login")} before queuing jobs.`);
  }
}

type RunnerChoice = Pick<Config, "runner" | "agent">;

async function verifyConfigured({ runner, agent }: RunnerChoice): Promise<void> {
  try {
    await verifyRunner(runner);
  } catch (error) {
    throw new Error(
      `${(error as Error).message}, or pick another runner with openmill runner <${RUNNERS.join("|")}>`,
      { cause: error },
    );
  }

  if (runner !== "rex") {
    return;
  }

  if (agent) {
    await verifyAgent(agent);
  } else {
    p.log.warn(`No default agent. Run ${pc.bold("openmill config set agent <name>")} to pick one.`);
  }
}

async function promptRunner(current: Config): Promise<RunnerChoice> {
  const runner = answer(
    await p.select<RunnerName>({
      message: "Where should openmill run jobs?",
      options: [
        { value: "t3", label: RUNNER_LABELS.t3, hint: "each job is a T3 Code thread" },
        { value: "rex", label: RUNNER_LABELS.rex, hint: "each job is a terminal tab" },
      ],
      initialValue: current.runner,
    }),
  );

  await verifyRunner(runner);

  if (runner !== "rex") {
    return { runner };
  }

  const agent = await selectAgent(current.agent);

  await verifyAgent(agent);

  return { runner, agent };
}

async function promptConfig(path: string, current: Config): Promise<void> {
  const runner = await promptRunner(current);
  const concurrency = answer(
    await p.text({
      message: "How many jobs can run at once?",
      initialValue: String(current.concurrency),
      validate: configValidator("concurrency"),
    }),
  );

  const customKinds = PROMPT_KINDS.filter((kind) => current.prompts?.[kind] !== undefined);
  const hasCustomPrompts = customKinds.length > 0;
  const promptMode = answer(
    await p.select({
      message: "Which workflow prompts should openmill use?",
      options: [
        {
          value: "default",
          label: "Default",
          hint: "use openmill's built-in feature and followup instructions",
        },
        {
          value: "custom",
          label: "Custom",
          hint: "customize feature or followup instructions in your editor",
        },
      ],
      initialValue: hasCustomPrompts ? "custom" : "default",
    }),
  );

  const promptUpdates = new Map<PromptKind, string | undefined>();

  if (promptMode === "default") {
    for (const kind of customKinds) {
      promptUpdates.set(kind, undefined);
    }
  } else {
    const selected = answer(
      await p.multiselect({
        message: "Which prompts do you want to customize?",
        options: PROMPT_KINDS.map((kind) => ({
          value: kind,
          label: kind,
          hint: current.prompts?.[kind] !== undefined ? "customized" : "default",
        })),
        initialValues: hasCustomPrompts ? customKinds : [...PROMPT_KINDS],
        required: false,
      }),
    );

    for (const kind of selected) {
      p.log.step(`Opening ${kind} prompt in your editor...`);
      const initial = current.prompts?.[kind] ?? DEFAULT_PROMPTS[kind];
      const edited = await editInEditor(initial, `${kind}-prompt.md`);

      if (edited === undefined) {
        p.log.info(`No changes to ${kind} prompt.`);
      } else {
        promptUpdates.set(kind, edited);
      }
    }
  }

  await writeSetupFields(path, runner);
  await writeConfigValue(path, "concurrency", Number(concurrency));

  for (const [kind, value] of promptUpdates) {
    await writePromptOverride(path, kind, value);

    if (value !== undefined) {
      p.log.success(`Saved custom ${kind} prompt.`);
    }
  }

  if (promptMode === "default" && hasCustomPrompts) {
    p.log.info("Reset global prompt overrides to defaults.");
  }
}

async function setUpMacosNotifier(paths: Paths): Promise<void> {
  if (process.platform !== "darwin") {
    return;
  }

  let note: string | undefined;

  await step("Setting up macOS notifications", async () => {
    const result = await ensureMacosNotifierApp({
      appPath: paths.notifierApp,
      hashPath: paths.notifierAppHash,
      iconPath,
    });

    if (result.status === "built") {
      // The first notification makes macOS ask for permission while the user is watching.
      void run("open", [
        "-g",
        "-a",
        paths.notifierApp,
        "--args",
        "--title",
        "openmill",
        "--body",
        "Notifications enabled",
        "--group",
        "openmill-setup",
      ]);
    }

    note = result.status === "skipped" ? result.note : undefined;

    return result.status;
  });

  if (note) {
    p.log.warn(note);
  }
}

async function stopStaleServer(reconfigured: boolean): Promise<void> {
  await step("Checking the server", async () => {
    const client = localClient();
    const status = await serverStatus(client);

    if (!status) {
      return "not running";
    }

    if (status.version === pkg.version && !reconfigured) {
      return "up to date";
    }

    await stopServer(client);

    return status.version === pkg.version
      ? "stopped to pick up new config"
      : `stopped ${status.version ?? "an old version"}`;
  });
}

async function install(options: InstallOptions): Promise<void> {
  const paths = resolvePaths();

  p.intro(pc.inverse(` openmill ${pkg.version} `));

  try {
    await checkPrerequisites();
    await mkdir(paths.home, { recursive: true, mode: 0o700 });
    await ensureConfigSchema(paths.configSchema);

    const config = await readConfig(paths.config);
    const wizard =
      (!config.setupComplete || options.reconfigure) &&
      !options.yes &&
      Boolean(process.stdin.isTTY);

    if (wizard) {
      await promptConfig(paths.config, config);
    } else {
      await verifyConfigured(config);
    }

    await setUpMacosNotifier(paths);
    await stopStaleServer(wizard);
    await writeSetupFields(paths.config, { setupComplete: true });

    p.note("openmill add <url-or-file>\nopenmill watch\nopenmill open <id>", "Next steps");
    p.outro("openmill is installed");
  } catch (error) {
    handleCancel(error, "Install cancelled");
  }
}

export function installCommand(): Command {
  return new Command("install")
    .description("check prerequisites and set up openmill")
    .option("-y, --yes", "accept defaults without prompting", false)
    .option("--reconfigure", "run the setup wizard again", false)
    .action(install);
}
