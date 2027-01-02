import { mkdir } from "node:fs/promises";
import * as p from "@clack/prompts";
import { iconPath } from "@openmill/assets";
import {
  runnerDescriptor,
  DEFAULT_PROMPTS,
  LOCAL_SERVER,
  MIN_NODE_MAJOR,
  PROMPT_KINDS,
  isNewerVersion,
  meetsNodeVersion,
  resolvePaths,
  resolveExecution,
  type Config,
  type Paths,
  type PromptKind,
} from "@openmill/core";
import {
  ensureConfigSchema,
  readConfig,
  setActiveServer,
  writeConfigValue,
  writePromptOverride,
  writeSetupFields,
} from "@openmill/worker/config";
import { Command } from "commander";
import pc from "picocolors";
import pkg from "../../package.json" with { type: "json" };
import { configValidator } from "../lib/config-prompts.ts";
import { localClient, localServer, stopWorker, workerStatus } from "../lib/connect.ts";
import { editInEditor } from "../lib/editor.ts";
import { ensureMacosNotifierApp } from "../lib/macos-notifier.ts";
import {
  pickAgent,
  pickRunner,
  selectAgent,
  selectRunner,
  todoReminder,
  verifyAgent,
  verifyRunner,
} from "../lib/runners.ts";
import { settingsProblem } from "../lib/settings.ts";
import { installSkill, refreshCopiedSkills, selectSkillDirs } from "../lib/skill.ts";
import {
  addServer,
  chooseServerName,
  chooseSshTarget,
  confirmSwitch,
  currentServer,
  stopLocalProcesses,
} from "../lib/servers.ts";
import { hasCommand, run } from "../lib/system.ts";
import { Cancelled, answer, handleCancel, step } from "../lib/ui.ts";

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

async function warnUnless(verify: Promise<string>, alternative?: string): Promise<void> {
  try {
    await verify;
  } catch (error) {
    p.log.warn(
      `${(error as Error).message}. Fix that before you add jobs${alternative ? `, or ${alternative}` : ""}. Run ${pc.bold("openmill doctor")} to check.`,
    );
  }
}

function warnProblem(config: Config): void {
  const problem = settingsProblem(resolveExecution(config));

  if (problem) {
    p.log.warn(problem);
  }
}

async function checkConfigured(config: Config): Promise<void> {
  const { runner, agent } = resolveExecution(config);

  await warnUnless(verifyRunner(runner));

  if (agent) {
    await warnUnless(
      verifyAgent(agent),
      `pick another agent with ${pc.bold(`openmill config set agent <${runnerDescriptor(runner).agents?.join("|")}>`)}`,
    );
  }

  warnProblem(config);
}

async function promptRunner(
  current: Config,
): Promise<{ choice: Pick<Config, "runner"> & { agent?: string }; reminder: string | undefined }> {
  const runner = await pickRunner(await selectRunner(current.runner), true);
  const name = runner.value;
  const agent = runnerDescriptor(name).agents
    ? await pickAgent(name, await selectAgent(name, current.runners[name]?.agent), true)
    : undefined;

  return {
    choice: agent ? { runner: name, agent: agent.value } : { runner: name },
    reminder: todoReminder(runner, agent),
  };
}

interface WizardResult {
  // What the user still has to install.
  reminder: string | undefined;
  skillDirs: string[];
}

async function promptConfig(path: string, current: Config): Promise<WizardResult> {
  const { choice, reminder } = await promptRunner(current);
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

  const skillDirs = await selectSkillDirs(
    "Install the openmill agent skill? Pick where, or deselect all to skip.",
  );

  // An older worker would reload the migrated file without seeing worktree setup.
  const client = localClient();
  const status = await workerStatus(client);

  if (status && isNewerVersion(pkg.version, status.version)) {
    await stopWorker(client);
  }

  await writeSetupFields(path, choice);
  warnProblem(await writeConfigValue(path, "concurrency", Number(concurrency)));

  for (const [kind, value] of promptUpdates) {
    await writePromptOverride(path, kind, value);

    if (value !== undefined) {
      p.log.success(`Saved custom ${kind} prompt.`);
    }
  }

  if (promptMode === "default" && hasCustomPrompts) {
    p.log.info("Reset global prompt overrides to defaults.");
  }

  return { reminder, skillDirs };
}

const NEW_SERVER = "";

// stopStale runs after this, so the next command starts a worker on the chosen server.
async function promptServer(paths: Paths): Promise<void> {
  while (true) {
    const { activeServer, servers } = await readConfig(paths.config);
    let name = answer(
      await p.select({
        message: "Which server should keep track of your jobs?",
        options: [
          { value: LOCAL_SERVER, label: "Local", hint: "on this machine" },
          ...Object.entries(servers).map(([value, { ssh }]) => ({
            value,
            label: value,
            hint: ssh,
          })),
          {
            value: NEW_SERVER,
            label: "Remote over SSH",
            hint: "share one job graph between machines",
          },
        ],
        initialValue: activeServer,
      }),
    );

    const current = await currentServer();

    // After a hand edit to config.json, the worker can still be on another server.
    if (name === activeServer && name === current) {
      return;
    }

    try {
      if (name === NEW_SERVER) {
        name = await chooseServerName(servers);
        await addServer(name, await chooseSshTarget(), (message) => p.log.step(message));
      }

      if (await confirmSwitch(current, name)) {
        await setActiveServer(paths.config, name);

        return;
      }
    } catch (error) {
      if (error instanceof Cancelled) {
        throw error;
      }

      p.log.error((error as Error).message);
    }
  }
}

async function setUpSkills(paths: Paths, dirs: string[]): Promise<void> {
  for (const path of await refreshCopiedSkills(paths)) {
    p.log.info(`Updated the openmill skill in ${path}`);
  }

  for (const dir of dirs) {
    const { path, result } = await installSkill(paths, dir);

    if (result === "unmanaged") {
      p.log.warn(
        `Skipped ${path}, which openmill didn't create or you edited. Run ${pc.bold("openmill skill install --force")} to replace it.`,
      );
    } else {
      p.log.success(`Installed the openmill skill in ${path}`);
    }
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

// The next command starts whatever this stops.
async function stopStale(reconfigured: boolean): Promise<void> {
  let inUse: string | undefined;

  await step("Checking the worker and server", async () => {
    const client = localClient();
    const status = await workerStatus(client);
    const server = await localServer();
    const staleServer =
      server !== undefined &&
      (server.protocolVersion === null || isNewerVersion(pkg.version, server.version));

    if (staleServer && server.otherWorkers.length === 0) {
      const stopped = await stopLocalProcesses(server);

      return stopped.server
        ? `stopped ${server.version}`
        : "left the server alone, because it changed during the check";
    }

    if (staleServer) {
      inUse = `The local server still runs ${server.version} because ${server.otherWorkers.join(", ")} ${server.otherWorkers.length === 1 ? "is" : "are"} connected to it. Run ${pc.bold("openmill server stop")} when you're ready to upgrade it.`;
    }

    if (!status) {
      return server ? undefined : "not running";
    }

    if (status.version === pkg.version && !reconfigured) {
      return "up to date";
    }

    await stopWorker(client);

    return status.version === pkg.version
      ? "stopped to pick up new config"
      : `stopped ${status.version}`;
  });

  if (inUse) {
    p.log.warn(inUse);
  }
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

    let reminder: string | undefined;
    let skillDirs: string[] = [];

    if (wizard) {
      ({ reminder, skillDirs } = await promptConfig(paths.config, config));
      await promptServer(paths);
    } else {
      await checkConfigured(config);
    }

    await setUpSkills(paths, skillDirs);
    await setUpMacosNotifier(paths);
    await stopStale(wizard);
    await writeSetupFields(paths.config, { setupComplete: true });

    p.note("openmill add <url-or-file>\nopenmill watch\nopenmill show <id>", "Next steps");

    if (reminder) {
      p.log.warn(reminder);
    }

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
