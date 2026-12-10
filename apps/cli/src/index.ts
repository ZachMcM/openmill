#!/usr/bin/env node
import * as p from "@clack/prompts";
import {
  CONFIG_KEYS,
  JOB_STATES,
  REPO_CONFIG_KEYS,
  isConfigKey,
  isRepoConfigKey,
  parseEffort,
  parseModel,
  parseProvider,
  type JobState,
  type ParsedValue,
} from "@openmill/core";
import { Command, InvalidArgumentError } from "commander";
import pkg from "../package.json" with { type: "json" };
import { startServer } from "@openmill/server";
import type { Client } from "@openmill/server/client";
import pc from "picocolors";
import { connect, isRunning, localClient, stopServer } from "./connect.ts";
import { install, uninstall } from "./install.ts";
import { update } from "./update.ts";
import { promptCommand, repoQuery } from "./prompt-cmd.ts";
import { table, unwrap } from "./output.ts";
import { resolveTargetInput } from "./target.ts";
import { answer, Cancelled, fail, spin, state } from "./ui.ts";
import { resolveJob } from "./job-picker.ts";
import { formatJobs, listQuery } from "./jobs.ts";
import { watch } from "./watch.ts";

function collectOption(value: string, previous: string[]): string[] {
  return [...previous, value];
}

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
  .description("queue a Linear/Jira/Notion URL, local file, inline prompt, or interactive session")
  .argument("[target]", "Linear, Jira, or Notion URL, or a local file path")
  .option("--id <id>", "job ID (auto-derived for Linear, Jira, and local files)")
  .option(
    "--deps <ids>",
    "dependency job IDs to stack on top of (comma-separated or repeated)",
    collectOption,
    [],
  )
  .option("-p, --prompt <text>", "inline prompt target (requires --id)")
  .option(
    "--interactive",
    "create a stacked worktree and T3 Code thread without the autonomous PR loop",
    false,
  )
  .option("--repo <path>", "target repo (default: the git root of the current directory)")
  .option("--base <branch>", "base branch for jobs with no dependency")
  .option("--provider <name>", "T3 Code provider for this job", option(parseProvider))
  .option("--model <name>", "model for this job", option(parseModel))
  .option("--effort <level>", "effort for this job", option(parseEffort))
  .option("--force", "re-queue a job that already started", false)
  .action(async (target: string | undefined, options) => {
    const resolved = resolveTargetInput(target, options, process.cwd());
    const client = await connect();
    const job = await spin(`queuing ${resolved.id}`, () =>
      unwrap(
        client.jobs.$post({
          json: {
            repo: options.repo ?? process.cwd(),
            id: resolved.id,
            target: resolved.target,
            dependsOn: resolved.dependsOn,
            interactive: resolved.interactive,
            base: options.base,
            provider: options.provider,
            model: options.model,
            effort: options.effort,
            force: options.force,
          },
        }),
      ),
    );

    console.log(`${pc.green(job.action)} ${pc.bold(job.id)}`);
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
  .description("show a job and its T3 Code thread")
  .argument("[id]")
  .action(async (id: string | undefined) => {
    const resolved = await resolveJob(id, "show");

    if (!resolved) {
      return;
    }

    const { client, job: ref } = resolved;
    const job = await unwrap(
      client.jobs[":id"].$get({ param: { id: ref.id }, query: { repo: ref.repo } }),
    );
    const targetLabel =
      job.targetKind === "none" ? "interactive" : `${job.targetKind}: ${job.targetRef ?? ""}`;
    const mode: Array<[string, string]> = job.interactive ? [["mode", "interactive"]] : [];
    const fields: Array<[string, string]> = [
      ["id", pc.bold(job.id)],
      ["repo", job.repo],
      ["target", targetLabel],
      ...mode,
      ["deps", job.dependsOn.length > 0 ? job.dependsOn.join(", ") : "-"],
      ["state", `${state(job.state)}${job.reason ? ` (${job.reason})` : ""}`],
      ["branch", `${job.branch}${job.prBaseBranch ? ` -> ${job.prBaseBranch}` : ""}`],
      ["worktree", job.worktree],
      ["provider", job.provider ?? pc.dim("(default)")],
      ["model", job.model ?? pc.dim("(default)")],
      ["effort", job.effort ?? pc.dim("(default)")],
      ["thread", job.threadId ?? "-"],
      ["threadLink", job.threadLink ?? "-"],
      ["pr", job.prUrl ?? "-"],
      ["result", job.lastResult ? JSON.stringify(job.lastResult) : "-"],
    ];

    console.log(
      fields.map(([label, value]) => `${pc.dim(`${label}:`.padEnd(12))}${value}`).join("\n"),
    );
  });

program
  .command("open")
  .description("open a job's T3 Code thread")
  .argument("[id]")
  .action(async (id: string | undefined) => {
    const resolved = await resolveJob(id, "open");

    if (!resolved) {
      return;
    }

    const { client, job } = resolved;

    await unwrap(
      client.jobs[":id"].open.$post({ param: { id: job.id }, query: { repo: job.repo } }),
    );
  });

program
  .command("cancel")
  .description("cancel a job")
  .argument("[id]")
  .action(async (id: string | undefined) => {
    const resolved = await resolveJob(id, "cancel");

    if (!resolved) {
      return;
    }

    const { client, job } = resolved;

    if (job.state === "running") {
      const ok = answer(
        await p.confirm({
          message: `${job.id} is currently running. Cancel it?`,
          initialValue: false,
        }),
      );

      if (!ok) {
        p.cancel("Cancelled");

        return;
      }
    }

    const result = await unwrap(
      client.jobs[":id"].cancel.$post({ param: { id: job.id }, query: { repo: job.repo } }),
    );

    console.log(`${pc.bold(job.id)} is ${state(result.state)}`);

    if (result.stillRunning) {
      console.log(
        pc.dim(
          `its T3 Code thread is still working; stop the active turn in T3 Code: ${result.threadLink ?? result.threadId}`,
        ),
      );
    }
  });

program
  .command("requeue")
  .description(
    "resume a failed job's thread, approve an awaiting_push job's changes, or retry a needs_input job's follow-ups",
  )
  .argument("[id]")
  .action(async (id: string | undefined) => {
    const resolved = await resolveJob(id, "requeue");

    if (!resolved) {
      return;
    }

    const { client, job } = resolved;
    const result = await unwrap(
      client.jobs[":id"].requeue.$post({ param: { id: job.id }, query: { repo: job.repo } }),
    );

    console.log(`${pc.bold(job.id)} is ${state(result.state)}`);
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
    await unwrap(
      (await connect()).config[":key"].$put({
        param: { key },
        query: repoQuery(options),
        json: { value },
      }),
    );
  });

config
  .command("unset")
  .description("remove a value so the default applies")
  .argument("<key>", KEYS_HELP)
  .option("--repo <path>", REPO_HELP)
  .action(async (key: string, options: { repo?: string }) => {
    await unwrap(
      (await connect()).config[":key"].$delete({ param: { key }, query: repoQuery(options) }),
    );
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
          CONFIG_KEYS.map((key) => [key, display(values[key], "(T3 Code default)")]),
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
      log: (message) => console.error(message),
    });

    for (const signal of ["SIGINT", "SIGTERM"] as const) {
      process.on(signal, () => void running.close());
    }

    await running.closed;
  });

program
  .command("install")
  .description("check prerequisites, set up config, and install the verify skill")
  .option("-y, --yes", "accept defaults without prompting", false)
  .option("--reconfigure", "run the setup wizard again", false)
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
  .description("remove the verify skill, the notifier app, and the openmill launcher")
  .option("--purge", "also delete the openmill home directory", false)
  .option("-y, --yes", "don't ask before deleting", false)
  .action(uninstall);

try {
  await program.parseAsync();
} catch (error) {
  if (error instanceof Cancelled) {
    p.cancel("Cancelled");
  } else {
    fail((error as Error).message);
  }

  process.exitCode = 1;
}
