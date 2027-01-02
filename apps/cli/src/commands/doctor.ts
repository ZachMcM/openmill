import { existsSync } from "node:fs";
import {
  DEFAULT_CONFIG,
  LOCAL_SERVER,
  MIN_NODE_MAJOR,
  PROTOCOL_VERSION,
  RUNNER_LABELS,
  meetsNodeVersion,
  resolvePaths,
  resolveExecution,
  type Config,
  type Paths,
  type WorkerStatus,
} from "@openmill/core";
import type { LocalServer } from "@openmill/worker";
import { readConfig } from "@openmill/worker/config";
import { Command } from "commander";
import pc from "picocolors";
import { localClient, localServer, workerStatus } from "../lib/connect.ts";
import { verifyAgent, verifyRunner } from "../lib/runners.ts";
import { serverLabel, serverProblem } from "../lib/servers.ts";
import { settingsProblem } from "../lib/settings.ts";
import { hasCommand, run } from "../lib/system.ts";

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
  const { runner, agent } = resolveExecution(config);
  const problem = settingsProblem(resolveExecution(config));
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

function checkWorker(paths: Paths, status: WorkerStatus | undefined): Check[] {
  return [
    status
      ? {
          level: "pass",
          label: "worker",
          detail: `running ${status.version} (pid ${status.pid})`,
        }
      : { level: "info", label: "worker", detail: "not running, starts on the next command" },
    { level: "info", label: "worker socket", detail: paths.workerSocket },
    { level: "info", label: "worker log", detail: paths.workerLog },
  ];
}

// This machine's server, which can be running for other machines even when this one uses another.
function checkLocalServer(paths: Paths, server: LocalServer | undefined): Check[] {
  const label = "local server";
  const pid = server?.pid ? ` (pid ${server.pid})` : "";
  let check: Check;

  if (!server) {
    check = { level: "info", label, detail: "not running, starts on the next command" };
  } else if (server.protocolVersion === null) {
    check = {
      level: "warn",
      label,
      detail: `legacy daemon running ${server.version}${pid}; run openmill server stop to upgrade`,
    };
  } else {
    const others = server.otherWorkers;

    check = {
      level: "pass",
      label,
      detail: `running ${server.version}${pid}${others.length > 0 ? `, also used by ${others.join(", ")}` : ""}`,
    };
  }

  return [
    check,
    { level: "info", label: "server socket", detail: paths.socket },
    { level: "info", label: "server log", detail: paths.log },
  ];
}

async function checkSsh(): Promise<Check> {
  return (await run("ssh", ["-V"])).ok
    ? { level: "pass", label: "ssh" }
    : { level: "fail", label: "ssh", detail: "not found on PATH, and remote servers need it" };
}

function checkConnection(server: string, status: WorkerStatus | undefined): Check {
  const label = "active server";

  if (!status) {
    return { level: "info", label, detail: `${server}, not checked until the worker starts` };
  }

  const problem = serverProblem(status);

  if (problem) {
    return { level: "fail", label, detail: `${server}: ${problem}` };
  }

  if (status.serverProtocolVersion !== PROTOCOL_VERSION) {
    return {
      level: "fail",
      label,
      detail: `${server} runs ${status.serverVersion}, which isn't compatible with this openmill; run openmill update`,
    };
  }

  const warning = status.serverWarning;

  return warning
    ? { level: "warn", label, detail: `${server}: ${warning}` }
    : { level: "pass", label, detail: `${server}, online, ${status.serverVersion}` };
}

async function checkServer(
  paths: Paths,
  config: Config,
  status: WorkerStatus | undefined,
): Promise<Check[]> {
  const active = status?.activeServer ?? config.activeServer;
  const server = await localServer();
  const hasRemote = active !== LOCAL_SERVER || Object.keys(config.servers).length > 0;

  return [
    ...(hasRemote ? [await checkSsh()] : []),
    checkConnection(serverLabel(active, config.servers), status),
    ...(active === config.activeServer
      ? []
      : [
          {
            level: "warn" as const,
            label: "config",
            detail: `config.json names ${config.activeServer}; run openmill server use ${config.activeServer}`,
          },
        ]),
    ...(active === LOCAL_SERVER || server ? checkLocalServer(paths, server) : []),
  ];
}

function print({ level, label, detail }: Check): void {
  console.log(`${MARKS[level]} ${label}${detail ? pc.dim(` ${detail}`) : ""}`);
}

async function doctor(): Promise<void> {
  const paths = resolvePaths();
  const status = await workerStatus(localClient());
  // checkConfig reports a config.json that can't be read.
  const config = await readConfig(paths.config).catch(() => DEFAULT_CONFIG);
  const groups = await Promise.all([
    checkNode(),
    checkGit(),
    checkGh(),
    checkConfig(paths),
    checkMacosNotifier(paths),
    checkWorker(paths, status),
    checkServer(paths, config, status),
  ]);
  const checks = groups.flat();

  checks.forEach(print);

  if (checks.some((check) => check.level === "fail")) {
    process.exitCode = 1;
  }
}

export function doctorCommand(): Command {
  return new Command("doctor")
    .description("check prerequisites, config, the worker, and the server")
    .action(doctor);
}
