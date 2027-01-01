import { existsSync } from "node:fs";
import { RUNNER_LABELS, resolvePaths, type Config, type Paths } from "@openmill/core";
import { readConfig } from "@openmill/server/config";
import { Command } from "commander";
import pc from "picocolors";
import { legacyDaemonStatus, localClient, serverStatus } from "../lib/connect.ts";
import { verifyAgent, verifyRunner } from "../lib/runners.ts";
import { settingsProblem } from "../lib/settings.ts";
import { hasCommand, run } from "../lib/system.ts";
import { meetsNodeVersion, MIN_NODE_MAJOR } from "../lib/versions.ts";

type Level = "pass" | "info" | "warn" | "fail";

interface Check {
  level: Level;
  label: string;
  detail?: string;
}

const MARKS: Record<Level, string> = {
  pass: pc.green("✓"),
  info: pc.dim("·"),
  warn: pc.yellow("!"),
  fail: pc.red("✗"),
};

function checkNode(): Check[] {
  const version = process.versions.node;

  return [
    meetsNodeVersion(version)
      ? { level: "pass", label: "Node.js", detail: `v${version}` }
      : {
          level: "fail",
          label: "Node.js",
          detail: `v${version}, needs ${MIN_NODE_MAJOR} or later`,
        },
  ];
}

async function checkGit(): Promise<Check[]> {
  if (!(await hasCommand("git"))) {
    return [{ level: "fail", label: "git", detail: "not found on PATH" }];
  }

  const checks: Check[] = [{ level: "pass", label: "git" }];

  if ((await run("git", ["rev-parse", "--show-toplevel"])).ok) {
    const origin = await run("git", ["remote", "get-url", "origin"]);

    checks.push(
      origin.ok
        ? { level: "pass", label: "git origin", detail: origin.stdout.trim() }
        : {
            level: "warn",
            label: "git origin",
            detail: "this repo has no origin remote, so openmill can't push its branches",
          },
    );
  }

  return checks;
}

async function checkGh(): Promise<Check[]> {
  if (!(await hasCommand("gh"))) {
    return [{ level: "fail", label: "gh", detail: "not found on PATH" }];
  }

  return [
    (await run("gh", ["auth", "status"])).ok
      ? { level: "pass", label: "gh", detail: "signed in" }
      : { level: "fail", label: "gh", detail: "not signed in, run gh auth login" },
  ];
}

async function checkTool(label: string, verify: () => Promise<string>): Promise<Check> {
  try {
    return { level: "pass", label, detail: await verify() };
  } catch (error) {
    return { level: "fail", label, detail: (error as Error).message };
  }
}

async function checkRunners(config: Config): Promise<Check[]> {
  const { runner, agent } = config;
  const problem = settingsProblem(config);
  const checks = await Promise.all([
    checkTool(runner, () => verifyRunner(runner)),
    ...(agent ? [checkTool(agent, () => verifyAgent(agent))] : []),
  ]);

  return [
    {
      level: "info",
      label: "runner",
      detail: RUNNER_LABELS[runner],
    },
    ...checks,
    ...(problem ? [{ level: "warn" as const, label: "settings", detail: problem }] : []),
  ];
}

async function checkConfig(paths: Paths): Promise<Check[]> {
  let config: Config;

  try {
    config = await readConfig(paths.config);
  } catch (error) {
    return [
      { level: "fail", label: "config", detail: `${paths.config}: ${(error as Error).message}` },
    ];
  }

  return [
    ...(await checkRunners(config)),
    config.setupComplete
      ? { level: "pass", label: "config", detail: paths.config }
      : { level: "warn", label: "config", detail: "setup isn't complete, run openmill install" },
  ];
}

async function checkMacosNotifier(paths: Paths): Promise<Check[]> {
  if (process.platform !== "darwin") {
    return [];
  }

  if (existsSync(paths.notifierApp)) {
    return [{ level: "pass", label: "Openmill.app", detail: paths.notifierApp }];
  }

  return [
    {
      level: "warn",
      label: "Openmill.app",
      detail: (await hasCommand("swiftc"))
        ? "not built, run openmill install"
        : "not built, install Xcode Command Line Tools (xcode-select --install)",
    },
  ];
}

async function checkServer(paths: Paths): Promise<Check[]> {
  const [status, legacy] = await Promise.all([serverStatus(localClient()), legacyDaemonStatus()]);
  const server: Check = status
    ? { level: "pass", label: "server", detail: `running ${status.version} (pid ${status.pid})` }
    : legacy.kind === "legacy"
      ? {
          level: "warn",
          label: "server",
          detail: `legacy daemon running${legacy.version ? ` ${legacy.version}` : ""}${legacy.pid ? ` (pid ${legacy.pid})` : ""} on ${paths.socket}; run openmill server stop to upgrade`,
        }
      : { level: "info", label: "server", detail: "not running, starts on the next command" };

  return [
    server,
    { level: "info", label: "socket", detail: paths.workerSocket },
    { level: "info", label: "log", detail: paths.workerLog },
  ];
}

function print({ level, label, detail }: Check): void {
  console.log(`${MARKS[level]} ${label}${detail ? pc.dim(` ${detail}`) : ""}`);
}

async function doctor(): Promise<void> {
  const paths = resolvePaths();
  const groups = await Promise.all([
    checkNode(),
    checkGit(),
    checkGh(),
    checkConfig(paths),
    checkMacosNotifier(paths),
    checkServer(paths),
  ]);
  const checks = groups.flat();

  checks.forEach(print);

  if (checks.some((check) => check.level === "fail")) {
    process.exitCode = 1;
  }
}

export function doctorCommand(): Command {
  return new Command("doctor")
    .description("check prerequisites, config, and server status")
    .action(doctor);
}
