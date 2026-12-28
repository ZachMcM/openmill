import { existsSync } from "node:fs";
import {
  RUNNER_LABELS,
  resolvePaths,
  type Config,
  type JobSummary,
  type Paths,
} from "@openmill/core";
import { readConfig } from "@openmill/server/config";
import { Command } from "commander";
import pc from "picocolors";
import { localClient, serverStatus } from "../lib/connect.ts";
import { countByRunner, unfinishedOn, verifyAgent, verifyRunner } from "../lib/runners.ts";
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

async function checkT3(): Promise<Check[]> {
  const t3 = await checkTool("t3", () => verifyRunner("t3"));

  return t3.level === "pass" ? [t3, ...(await checkT3Project())] : [t3];
}

async function checkRex(agent: string | null | undefined): Promise<Check[]> {
  const rex = await checkTool("rex", () => verifyRunner("rex"));

  return agent ? [rex, await checkTool(agent, () => verifyAgent(agent))] : [rex];
}

async function unfinishedJobs(): Promise<JobSummary[]> {
  try {
    return (await localClient().jobs.list()).jobs;
  } catch {
    return [];
  }
}

async function checkRunners(config: Config): Promise<Check[]> {
  const { runner } = config;
  const problem = settingsProblem(config);
  const others = [...countByRunner(await unfinishedJobs())].filter(([name]) => name !== runner);
  const needed = [runner, ...others.map(([name]) => name)];
  const checks = await Promise.all(
    needed.map((name) =>
      name === "t3" ? checkT3() : checkRex(runner === "rex" ? config.agent : null),
    ),
  );

  return [
    {
      level: "info",
      label: "runner",
      detail: [RUNNER_LABELS[runner], ...others.map((other) => unfinishedOn(...other))].join(", "),
    },
    ...checks.flat(),
    ...(problem ? [{ level: "warn" as const, label: "settings", detail: problem }] : []),
  ];
}

async function checkT3Project(): Promise<Check[]> {
  const repo = await run("git", ["rev-parse", "--show-toplevel"]);

  if (!repo.ok) {
    return [];
  }

  const root = repo.stdout.trim();
  const threads = await run("t3", ["thread", "list", "--project", root, "--json"]);

  if (threads.ok) {
    return [{ level: "pass", label: "T3 Code project", detail: root }];
  }

  return [
    { level: "warn", label: "T3 Code project", detail: t3ProjectProblem(threads.stderr, root) },
  ];
}

function t3ProjectProblem(stderr: string, root: string): string {
  if (stderr.includes("No running T3 Code server")) {
    return "T3 Code isn't running, start it before queuing jobs";
  }

  if (stderr.includes("No T3 Code project matches")) {
    return `this repo isn't a T3 Code project yet, run t3 project add ${root}`;
  }

  return stderr.trim().split("\n")[0] || "t3 thread list failed";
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
  const status = await serverStatus(localClient());
  const server: Check = status
    ? { level: "pass", label: "server", detail: `running ${status.version} (pid ${status.pid})` }
    : { level: "info", label: "server", detail: "not running, starts on the next command" };

  return [
    server,
    { level: "info", label: "socket", detail: paths.socket },
    { level: "info", label: "log", detail: paths.log },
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
