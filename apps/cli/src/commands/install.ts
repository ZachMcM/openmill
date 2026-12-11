import { mkdir } from "node:fs/promises";
import * as p from "@clack/prompts";
import { iconPath } from "@openmill/assets";
import {
  SKILL_INSTALL_METHODS,
  SKILL_TARGETS,
  resolvePaths,
  type Config,
  type Paths,
  type SkillInstallConfig,
  type SkillInstallMethod,
  type SkillTarget,
} from "@openmill/core";
import {
  ensureConfigSchema,
  readConfig,
  writeConfigValue,
  writeSetupState,
} from "@openmill/server/config";
import { Command } from "commander";
import pc from "picocolors";
import pkg from "../../package.json" with { type: "json" };
import {
  configValidator,
  promptEffort,
  promptModel,
  promptProvider,
} from "../lib/config-prompts.ts";
import { localClient, serverStatus, stopServer } from "../lib/connect.ts";
import { ensureMacosNotifierApp } from "../lib/macos-notifier.ts";
import { detectSkillTargets, installVerifySkill } from "../lib/skills.ts";
import { hasCommand, run } from "../lib/system.ts";
import { answer, handleCancel, step } from "../lib/ui.ts";
import { meetsNodeVersion, MIN_NODE_MAJOR } from "../lib/versions.ts";

interface InstallOptions {
  yes: boolean;
  reconfigure: boolean;
}

const SKILL_TARGET_LABELS: Record<SkillTarget, string> = {
  claude: "Claude (~/.claude/skills)",
  codex: "Codex (~/.codex/skills)",
  antigravity: "Antigravity (~/.gemini/config/skills)",
};

const SKILL_METHOD_LABELS: Record<SkillInstallMethod, { label: string; hint: string }> = {
  symlink: { label: "Symlink", hint: "one copy in ~/.agents/skills, linked into each agent" },
  copy: { label: "Copy", hint: "a separate copy in each agent's folder" },
};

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

async function promptConfig(path: string, current: Config): Promise<SkillInstallConfig> {
  const provider = await promptProvider(current.provider);
  const model = await promptModel(current.model, { required: provider !== undefined });
  const effort = await promptEffort(current.effort);
  const concurrency = answer(
    await p.text({
      message: "How many jobs can run at once?",
      initialValue: String(current.concurrency),
      validate: configValidator("concurrency"),
    }),
  );
  const method = answer(
    await p.select({
      message: "How should openmill install its openmill-verify skill?",
      options: SKILL_INSTALL_METHODS.map((value) => ({ value, ...SKILL_METHOD_LABELS[value] })),
      initialValue: current.skills?.method ?? "symlink",
    }),
  );
  const targets = answer(
    await p.multiselect({
      message: "Which agents should get the openmill-verify skill?",
      options: SKILL_TARGETS.map((value) => ({ value, label: SKILL_TARGET_LABELS[value] })),
      initialValues: current.skills?.targets ?? detectSkillTargets(),
      required: false,
    }),
  );

  await writeConfigValue(path, "provider", provider);
  await writeConfigValue(path, "model", model);
  await writeConfigValue(path, "effort", effort);
  await writeConfigValue(path, "concurrency", Number(concurrency));

  return { method, targets };
}

async function setUpSkill(skills: SkillInstallConfig | undefined): Promise<void> {
  if (!skills || skills.targets.length === 0) {
    return;
  }

  let conflicts: string[] = [];

  await step("Installing the openmill-verify skill", async () => {
    conflicts = (await installVerifySkill(skills)).conflicts;

    return `${skills.method}: ${skills.targets.join(", ")}`;
  });

  for (const path of conflicts) {
    p.log.warn(`Skipped ${path}: it exists and openmill didn't create it.`);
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
    let skills = config.skills;

    if (wizard) {
      skills = await promptConfig(paths.config, config);
      await writeSetupState(paths.config, { skills });
    } else if (!config.setupComplete) {
      skills = { method: "symlink", targets: detectSkillTargets() };
      await writeSetupState(paths.config, { skills });
    }

    await setUpSkill(skills);
    await setUpMacosNotifier(paths);
    await stopStaleServer();
    await writeSetupState(paths.config, { setupComplete: true });

    p.note("openmill add <url-or-file>\nopenmill watch\nopenmill open <id>", "Next steps");
    p.outro("openmill is installed");
  } catch (error) {
    handleCancel(error, "Install cancelled");
  }
}

export function installCommand(): Command {
  return new Command("install")
    .description("check prerequisites, set up config, and install the openmill-verify skill")
    .option("-y, --yes", "accept defaults without prompting", false)
    .option("--reconfigure", "run the setup wizard again", false)
    .action(install);
}
