#!/usr/bin/env node
import {
  CONFIG_KEYS,
  JOB_STATES,
  REPO_CONFIG_KEYS,
  isConfigKey,
  isRepoConfigKey,
  parseAgent,
  parseEffort,
  parseModel,
  parsePermissionMode,
  parseTerminal,
  type JobState,
  type ParsedValue,
} from "@openmill/core";
import { Command, InvalidArgumentError } from "commander";
import pkg from "../package.json" with { type: "json" };
import { startServer } from "@openmill/server";
import type { Client } from "@openmill/server/client";
import pc from "picocolors";
import { connect, isRunning, localClient, stopServer } from "./connect.ts";
import { collectDocs } from "./docs.ts";
import { hook, readStdin } from "./hook.ts";
import { install, uninstall } from "./install.ts";
import { update } from "./update.ts";
import { promptCommand, repoQuery } from "./prompt-cmd.ts";
import { table, unwrap } from "./output.ts";
import { fail, jobState, spin, state, warn } from "./ui.ts";
import { formatJobs, listQuery } from "./jobs.ts";
import { watch } from "./watch.ts";

function option<T>(parse: (value: string) => ParsedValue<T>) {
  return (value: string): T => {
    const parsed = parse(value);

    if (!parsed.ok) {
      throw new InvalidArgumentError(parsed.error);
    }

    return parsed.value;
  };
}

function jobStateArg(value: string): JobState {
  if (!JOB_STATES.includes(value as JobState)) {
    throw new Error(`unknown state "${value}" (expected one of: ${JOB_STATES.join(", ")})`);
  }

  return value as JobState;
}

async function runningClient(): Promise<Client | undefined> {
  const client = localClient();

  if (await isRunning(client)) {
    return client;
  }

  console.log(pc.dim("not running"));

  return undefined;
}

const program = new Command()
  .name("openmill")
  .description(pkg.description)
  .version(pkg.version, "-v, --version");

program
  .command("add")
  .description("queue design docs as jobs")
  .argument("<paths...>", "design docs or directories of them")
  .option("--repo <path>", "target repo (default: the git root of the current directory)")
  .option("--base <branch>", "base branch for jobs with no dependency")
  .option("--agent <name>", "agent for these jobs", option(parseAgent))
  .option(
    "--permission-mode <mode>",
    "permission mode for these jobs: auto or bypass",
    option(parsePermissionMode),
  )
  .option(
    "--terminal <name>",
    "terminal for these jobs: rex, herdr, or tmux",
    option(parseTerminal),
  )
  .option("--model <name>", "model for these jobs", option(parseModel))
  .option("--effort <level>", "effort for these jobs", option(parseEffort))
  .option("--force", "re-queue jobs that already started", false)
  .action(async (paths: string[], options) => {
    const { docs, warnings } = await collectDocs(paths, process.cwd());

    for (const warning of warnings) {
      warn(warning);
    }

    const client = await connect();
    const { jobs } = await spin(`queuing ${docs.length} docs`, () =>
      unwrap(
        client.jobs.$post({
          json: {
            repo: options.repo ?? process.cwd(),
            base: options.base,
            agent: options.agent,
            permissionMode: options.permissionMode,
            terminal: options.terminal,
            model: options.model,
            effort: options.effort,
            force: options.force,
            docs,
          },
        }),
      ),
    );

    for (const job of jobs) {
      console.log(
        `${job.action === "unchanged" ? pc.dim(job.action) : pc.green(job.action)} ${pc.bold(job.id)}`,
      );
    }
  });

function listCommand(name: string, description: string) {
  return program
    .command(name)
    .description(description)
    .option("--since <when>", "only jobs updated since a duration like 3d or a date")
    .option("--state <states...>", "only jobs in these states, comma-separated or repeated")
    .option("--repo <path>", "only jobs in the repo at this path")
    .option("-a, --all", "include merged, cancelled, and closed jobs");
}

function listOptions(options: { since?: string; state?: string[]; repo?: string; all?: boolean }) {
  return {
    ...options,
    state: options.state?.flatMap((value) => value.split(",")).map(jobStateArg),
  };
}

listCommand("ls", "list jobs").action(async (options) => {
  const query = listQuery(listOptions(options));

  console.log(formatJobs(await unwrap((await connect()).jobs.$get({ query }))));
});

listCommand("watch", "list jobs and keep the list updated as they change").action(
  async (options) => {
    await watch(listOptions(options));
  },
);

program
  .command("show")
  .description("show a job, its window, and its Claude session")
  .argument("<id>")
  .action(async (id: string) => {
    const job = await unwrap(
      (await connect()).jobs[":id"].$get({ param: { id }, query: { repo: process.cwd() } }),
    );
    const fields: Array<[string, string]> = [
      ["id", pc.bold(job.id)],
      ["repo", job.repo],
      ["state", `${jobState(job)}${job.reason ? ` (${job.reason})` : ""}`],
      ["branch", `${job.branch}${job.prBaseBranch ? ` -> ${job.prBaseBranch}` : ""}`],
      ["worktree", job.worktree],
      ["window", job.window ?? "-"],
      ["session", job.sessionId ?? "-"],
      ["transcript", job.transcriptPath ?? "-"],
      ["pr", job.prUrl ?? "-"],
      ["capture", job.capturePath ?? "-"],
      ["result", job.lastResult ? JSON.stringify(job.lastResult) : "-"],
    ];

    console.log(
      fields.map(([label, value]) => `${pc.dim(`${label}:`.padEnd(12))}${value}`).join("\n"),
    );
  });

program
  .command("open")
  .description("focus a job's window, or reopen its session in a new one")
  .argument("<id>")
  .action(async (id: string) => {
    await unwrap(
      (await connect()).jobs[":id"].open.$post({ param: { id }, query: { repo: process.cwd() } }),
    );
  });

program
  .command("cancel")
  .description("close a job's window and cancel it")
  .argument("<id>")
  .action(async (id: string) => {
    const result = await unwrap(
      (await connect()).jobs[":id"].cancel.$post({ param: { id }, query: { repo: process.cwd() } }),
    );

    console.log(`${pc.bold(id)} is ${state(result.state)}`);
  });

program
  .command("requeue")
  .description(
    "resume a failed job's session, approve an awaiting_push job's changes, or retry a needs_input job's follow-ups",
  )
  .argument("<id>")
  .action(async (id: string) => {
    const result = await unwrap(
      (await connect()).jobs[":id"].requeue.$post({
        param: { id },
        query: { repo: process.cwd() },
      }),
    );

    console.log(`${pc.bold(id)} is ${state(result.state)}`);
  });

program
  .command("clean")
  .description("close the windows of done, merged, closed, and cancelled jobs")
  .action(async () => {
    const { closed } = await unwrap((await connect()).clean.$post());

    console.log(`closed ${closed} ${closed === 1 ? "window" : "windows"}`);
  });

program
  .command("hook", { hidden: true })
  .description("forward an agent hook event to the server")
  .argument("<event>")
  .action(async (event: string) => {
    await hook(event, await readStdin());
  });

const config = program.command("config").description("read and write config.json");
const REPO_HELP = "the repo whose overrides to use";
const KEYS_HELP = `${CONFIG_KEYS.join(", ")}; with --repo: ${REPO_CONFIG_KEYS.join(", ")}`;

function display(value: unknown, fallback: string): string {
  return value === undefined ? pc.dim(fallback) : String(value);
}

config
  .command("get")
  .argument("<key>", KEYS_HELP)
  .option("--repo <path>", REPO_HELP)
  .action(async (key: string, options: { repo?: string }) => {
    const { config: values, repo } = await unwrap(
      (await connect()).config.$get({ query: repoQuery(options) }),
    );

    if (repo && isRepoConfigKey(key)) {
      console.log(String(repo.resolved[key] ?? ""));
    } else if (!repo && isConfigKey(key)) {
      console.log(String(values[key] ?? ""));
    } else {
      throw new Error(`unknown config key ${key}`);
    }
  });

config
  .command("set")
  .argument("<key>", KEYS_HELP)
  .argument("<value>")
  .option("--repo <path>", REPO_HELP)
  .action(async (key: string, value: string, options: { repo?: string }) => {
    const { note } = await unwrap(
      (await connect()).config[":key"].$put({
        param: { key },
        query: repoQuery(options),
        json: { value },
      }),
    );

    if (note) {
      console.log(note);
    }
  });

config
  .command("unset")
  .description("remove a value so the default applies")
  .argument("<key>", KEYS_HELP)
  .option("--repo <path>", REPO_HELP)
  .action(async (key: string, options: { repo?: string }) => {
    const { note } = await unwrap(
      (await connect()).config[":key"].$delete({ param: { key }, query: repoQuery(options) }),
    );

    if (note) {
      console.log(note);
    }
  });

config
  .command("list")
  .option("--repo <path>", REPO_HELP)
  .action(async (options: { repo?: string }) => {
    const { config: values, repo } = await unwrap(
      (await connect()).config.$get({ query: repoQuery(options) }),
    );

    if (!repo) {
      console.log(
        table(
          ["KEY", "VALUE"],
          CONFIG_KEYS.map((key) => [key, display(values[key], "(agent default)")]),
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
          display(repo.resolved[key], "(default)"),
          key in repo.overrides ? "repo" : pc.dim("global"),
        ]),
      ),
    );
  });

program.addCommand(promptCommand());

const server = program.command("server").description("manage the background server");

server.command("status").action(async () => {
  const client = await runningClient();

  if (!client) {
    return;
  }

  const status = await unwrap(client.status.$get());

  console.log(
    `${pc.green("running")} ${status.version} (pid ${status.pid}), ${status.running} running jobs, ${status.queued} queued`,
  );
});

server.command("stop").action(async () => {
  const client = await runningClient();

  if (!client) {
    return;
  }

  await spin("stopping the server", () => stopServer(client));
  console.log("stopped");
});

server
  .command("run", { hidden: true })
  .description("run the server in the foreground")
  .action(async () => {
    const running = await startServer({
      version: pkg.version,
      hookCommand: [process.execPath, ...process.execArgv, process.argv[1] as string],
      log: (message) => console.error(message),
    });

    for (const signal of ["SIGINT", "SIGTERM"] as const) {
      process.on(signal, () => void running.close());
    }

    await running.closed;
  });

program
  .command("install")
  .description("install openmill globally and set up the Claude plugin")
  .option("-y, --yes", "accept defaults without prompting", false)
  .action(install);

program
  .command("update")
  .description("update openmill to the latest release")
  .option("--prerelease", "include -rc.<n> prereleases", false)
  .option("--version <tag>", "install a specific release tag")
  .option("--force", "reinstall even if already on the target version", false)
  .action(update);

program
  .command("uninstall")
  .description("remove the Claude plugin and the global package")
  .option("--purge", "also delete the openmill home directory", false)
  .option("-y, --yes", "don't ask before deleting", false)
  .action(uninstall);

try {
  await program.parseAsync();
} catch (error) {
  fail((error as Error).message);
  process.exitCode = 1;
}
