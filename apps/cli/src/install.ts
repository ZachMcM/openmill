import { mkdir, readlink, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import * as p from "@clack/prompts";
import { iconPath } from "@openmill/assets";
import {
  DEFAULT_CONFIG,
  EFFORTS,
  SKILL_INSTALL_METHODS,
  SKILL_TARGETS,
  parseConfigValue,
  type Config,
  type ConfigKey,
  type SkillInstallConfig,
  type SkillInstallMethod,
  type SkillTarget,
} from "@openmill/core";
import {
  ensureConfigSchema,
  readConfig,
  resolvePaths,
  writeConfigValue,
  writeSetupState,
  type Paths,
} from "@openmill/server";
import pc from "picocolors";
import pkg from "../package.json" with { type: "json" };
import { localClient, serverStatus, stopServer } from "./connect.ts";
import { ensureMacosNotifierApp } from "./macos-notifier.ts";
import { installVerifySkill, uninstallVerifySkill } from "./skills.ts";
import { hasCommand, run } from "./system.ts";
import { answer, Cancelled } from "./ui.ts";
import { isInside, meetsNodeVersion, MIN_NODE_MAJOR } from "./versions.ts";

export interface InstallOptions {
  yes: boolean;
  reconfigure: boolean;
}

export interface UninstallOptions {
  yes: boolean;
  purge: boolean;
}

const DEFAULT_SKILLS: SkillInstallConfig = {
  method: "symlink",
  targets: [...SKILL_TARGETS],
};

const PROJECT_DEFAULT = "";
const OTHER_PROVIDER = "other";

const PROVIDERS = [
  { value: PROJECT_DEFAULT, label: "Project default", hint: "whatever the T3 Code project uses" },
  { value: "claudeAgent", label: "Claude" },
  { value: "codex", label: "Codex" },
  { value: "antigravity", label: "Antigravity" },
  { value: OTHER_PROVIDER, label: "Other", hint: "type a provider instance id" },
];

const SKILL_TARGET_LABELS: Record<SkillTarget, string> = {
  claude: "Claude (~/.claude/skills)",
  codex: "Codex (~/.codex/skills)",
  antigravity: "Antigravity (~/.gemini/config/skills)",
};

const SKILL_METHOD_LABELS: Record<SkillInstallMethod, { label: string; hint: string }> = {
  symlink: { label: "Symlink", hint: "one copy in ~/.agents/skills, linked into each agent" },
  copy: { label: "Copy", hint: "a separate copy in each agent's folder" },
};

async function step(title: string, task: () => Promise<string | void>): Promise<void> {
  const spinner = p.spinner();

  spinner.start(title);

  try {
    const note = await task();

    spinner.stop(`${title}${note ? pc.dim(` (${note})`) : ""}`);
  } catch (error) {
    spinner.error(title);
    throw error;
  }
}

function handleCancel(error: unknown, cancelled: string): void {
  if (error instanceof Cancelled) {
    p.cancel(cancelled);
    process.exitCode = 1;

    return;
  }

  throw error;
}

async function checkPrerequisites(): Promise<void> {
  if (!meetsNodeVersion(process.versions.node)) {
    throw new Error(
      `openmill needs Node ${MIN_NODE_MAJOR} or later, found ${process.versions.node}`,
    );
  }

  for (const tool of ["git", "gh", "t3"]) {
    if (!(await hasCommand(tool))) {
      throw new Error(
        tool === "t3"
          ? "t3 isn't on PATH. Install T3 Code and its t3 CLI; openmill runs every job in a T3 Code thread."
          : `${tool} isn't installed or isn't on PATH`,
      );
    }
  }

  if (!(await run("gh", ["auth", "status"])).ok) {
    p.log.warn(`gh isn't signed in. Run ${pc.bold("gh auth login")} before queuing jobs.`);
  }
}

function validator(key: ConfigKey) {
  return (input = "") => {
    const parsed = parseConfigValue(key, input);

    return parsed.ok ? undefined : parsed.error;
  };
}

async function promptProvider(current: Config): Promise<string | undefined> {
  const known = PROVIDERS.some((option) => option.value === current.provider);
  let initialValue: string;

  if (current.provider === undefined) {
    initialValue = PROJECT_DEFAULT;
  } else if (known) {
    initialValue = current.provider;
  } else {
    initialValue = OTHER_PROVIDER;
  }

  const provider = answer(
    await p.select({
      message: "Which T3 Code provider should run jobs by default?",
      options: PROVIDERS,
      initialValue,
    }),
  );

  if (provider !== OTHER_PROVIDER) {
    return provider === PROJECT_DEFAULT ? undefined : provider;
  }

  return answer(
    await p.text({
      message: "Provider instance id",
      initialValue: known ? "" : current.provider,
      validate: validator("provider"),
    }),
  ).trim();
}

async function promptConfig(path: string, current: Config): Promise<SkillInstallConfig> {
  const provider = await promptProvider(current);
  const model = answer(
    await p.text({
      message: "Default model",
      placeholder: provider
        ? "required by t3 thread start for provider and effort flags (blank uses project default)"
        : "blank uses the T3 Code project default",
      initialValue: current.model ?? "",
    }),
  ).trim();
  const effort = answer(
    await p.select({
      message: "How much effort should agents spend?",
      options: EFFORTS.map((value) => ({ value })),
      initialValue: (EFFORTS as readonly string[]).includes(current.effort)
        ? current.effort
        : DEFAULT_CONFIG.effort,
    }),
  );
  const concurrency = answer(
    await p.text({
      message: "How many jobs can run at once?",
      initialValue: String(current.concurrency),
      validate: validator("concurrency"),
    }),
  );
  const method = answer(
    await p.select({
      message: "How should openmill install its verify skill?",
      options: SKILL_INSTALL_METHODS.map((value) => ({ value, ...SKILL_METHOD_LABELS[value] })),
      initialValue: current.skills?.method ?? DEFAULT_SKILLS.method,
    }),
  );
  const targets = answer(
    await p.multiselect({
      message: "Which agents should get the verify skill?",
      options: SKILL_TARGETS.map((value) => ({ value, label: SKILL_TARGET_LABELS[value] })),
      initialValues: current.skills?.targets ?? DEFAULT_SKILLS.targets,
      required: false,
    }),
  );

  await writeConfigValue(path, "provider", provider);
  await writeConfigValue(path, "model", model === "" ? undefined : model);
  await writeConfigValue(path, "effort", effort);
  await writeConfigValue(path, "concurrency", Number(concurrency));

  return { method, targets };
}

async function setUpSkill(skills: SkillInstallConfig | undefined): Promise<void> {
  if (!skills || skills.targets.length === 0) {
    return;
  }

  await step("Installing the verify skill", async () => {
    await installVerifySkill(skills);

    return `${skills.method}: ${skills.targets.join(", ")}`;
  });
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

async function stopStaleServer(): Promise<void> {
  await step("Checking the server", async () => {
    const client = localClient();
    const status = await serverStatus(client);

    if (!status) {
      return "not running";
    }

    if (status.version === pkg.version) {
      return "up to date";
    }

    await stopServer(client);

    return `stopped ${status.version ?? "an old version"}`;
  });
}

export async function install(options: InstallOptions): Promise<void> {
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
    let skills = config.skills;

    if (wizard) {
      skills = await promptConfig(paths.config, config);
      await writeSetupState(paths.config, { setupComplete: true, skills });
    } else if (!config.setupComplete) {
      skills = DEFAULT_SKILLS;
      await writeSetupState(paths.config, { setupComplete: true, skills });
    }

    await setUpSkill(skills);
    await setUpMacosNotifier(paths);
    await stopStaleServer();

    p.note("openmill add <url-or-file>\nopenmill watch\nopenmill open <id>", "Next steps");
    p.outro("openmill is installed");
  } catch (error) {
    handleCancel(error, "Install cancelled");
  }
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

export async function uninstall(options: UninstallOptions): Promise<void> {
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

    await step("Removing the verify skill", async () => {
      await uninstallVerifySkill({ targets: skills?.targets ?? SKILL_TARGETS });
    });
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
