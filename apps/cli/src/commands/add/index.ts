import { resolve } from "node:path";
import * as p from "@clack/prompts";
import { fallbackIdPrefix, resolveExecution } from "@openmill/core";
import { ApiClientError, type Client } from "@openmill/worker/client";
import { Command } from "commander";
import pc from "picocolors";
import {
  addExecutionOptions,
  executionOptions,
  type ExecutionFlags,
} from "../../lib/agent-option.ts";
import { connect } from "../../lib/connect.ts";
import { readConfigSnapshot } from "../../lib/config-prompts.ts";
import { settingsLabel, warnUnusableAgents } from "../../lib/settings.ts";
import { collectOption, resolveTargetInput, type ResolvedTargetInput } from "../../lib/target.ts";
import { answer, Cancelled, isInteractive, spin } from "../../lib/ui.ts";
import { addBatchFromInput } from "./batch.ts";
import { savedForAdd, promptAdd, type AddOptions } from "./prompts.ts";

interface AddCommandOptions extends Omit<AddOptions, "agent">, ExecutionFlags {
  batch?: string;
}

const BATCH_HELP = `
Batch JSON example:
  openmill add --batch stack.json
  cat stack.json | openmill add --batch -

  {
    "runner": "rex",
    "agent": "codex",
    "jobs": [
      { "target": "https://linear.app/acme/issue/ENG-140/session-store" },
      { "target": "docs/login-ui.md", "deps": ["eng-140"] },
      { "id": "rate-limit", "prompt": "Add rate limiting", "deps": ["login-ui"], "effort": "high" }
    ]
  }

  Top-level settings and flags apply to every job, and a job's own settings win.
  null clears an inherited agent, model, or effort.
`;

async function fetchActiveJobs(client: Client, repo: string) {
  const { jobs } = await client.jobs.list({ repo: resolve(repo) });

  return jobs;
}

function submit(client: Client, resolved: ResolvedTargetInput, options: AddOptions) {
  return client.jobs.add({
    rexBlock: process.env.REX_BLOCK,
    repo: options.repo ?? process.cwd(),
    id: resolved.id,
    idSource: resolved.idSource,
    target: resolved.target,
    dependsOn: resolved.dependsOn,
    interactive: resolved.interactive,
    base: options.base,
    runner: options.runner,
    agent: options.agent,
    model: options.model,
    effort: options.effort,
    force: options.force,
  });
}

async function queue(client: Client, resolved: ResolvedTargetInput, options: AddOptions) {
  const label = resolved.id ?? fallbackIdPrefix(resolved.target.kind);

  try {
    return await spin(`queuing ${label}`, () => submit(client, resolved, options));
  } catch (error) {
    if (!(error instanceof ApiClientError) || error.status !== 409 || options.force) {
      throw error;
    }

    p.log.warn(error.message);
  }

  if (!answer(await p.confirm({ message: `Re-queue ${label}?` }))) {
    throw new Cancelled();
  }

  return spin(`re-queuing ${label}`, () => submit(client, resolved, { ...options, force: true }));
}

async function addInteractively(options: AddOptions): Promise<void> {
  const client = await connect();
  const jobs = await fetchActiveJobs(client, options.repo ?? process.cwd());

  p.intro(pc.inverse(" openmill add "));

  const input = await promptAdd(client, options, jobs);
  const job = await queue(client, input.resolved, input.options);

  p.outro(`${job.action} ${job.id}`);
  await warnUnusableAgents([job]);
}

export function addCommand(): Command {
  const command = new Command("add")
    .description(
      "queue a GitHub/Linear/Jira/Notion URL, local file, inline prompt, or interactive session",
    )
    .argument("[target]", "GitHub issue, Linear, Jira, or Notion URL, or a local file path")
    .option("--id <id>", "job ID (auto-derived if omitted)")
    .option(
      "--deps <ids>",
      "dependency job IDs to stack on top of (comma-separated or repeated)",
      collectOption,
      [],
    )
    .option("-p, --prompt <text>", "inline prompt target")
    .option(
      "--interactive",
      "create a stacked worktree and agent thread without the autonomous PR loop",
      false,
    )
    .option("--repo <path>", "target repo (default: the git root of the current directory)")
    .option("--base <branch>", "base branch for jobs with no dependency")
    .option("--force", "re-queue a job that already started", false)
    .option("--batch <path>", "queue multiple jobs from a JSON file, or - to read stdin");

  return addExecutionOptions(command, "new jobs")
    .addHelpText("after", BATCH_HELP)
    .action(async (target: string | undefined, flags: AddCommandOptions) => {
      const options = executionOptions(flags);

      if (options.batch !== undefined) {
        if (
          target !== undefined ||
          options.id !== undefined ||
          options.prompt !== undefined ||
          options.deps.length > 0 ||
          options.interactive
        ) {
          throw new Error(
            "--batch cannot be combined with a target, --id, --deps, --prompt, or --interactive",
          );
        }

        await addBatchFromInput(options.batch, options);

        return;
      }

      if (
        target === undefined &&
        options.prompt === undefined &&
        !options.interactive &&
        isInteractive()
      ) {
        await addInteractively(options);

        return;
      }

      const resolved = resolveTargetInput(target, options, process.cwd());
      const client = await connect();
      const label = resolved.id ?? fallbackIdPrefix(resolved.target.kind);

      if (options.runner) {
        const path = resolve(options.repo ?? process.cwd());
        const [{ config, repo }, jobs] = await Promise.all([
          readConfigSnapshot(path),
          fetchActiveJobs(client, path),
        ]);
        const id =
          resolved.id ?? (await client.jobs.suggestId({ repo: path, target: resolved.target })).id;
        const saved = await savedForAdd(client, jobs, id);
        const defaults = repo?.resolved ?? config;
        const base = saved ? { ...saved, runners: defaults.runners } : defaults;

        console.log(pc.dim(settingsLabel(resolveExecution(base, options))));
      }

      const job = await spin(`queuing ${label}`, () => submit(client, resolved, options));

      console.log(`${pc.green(job.action)} ${pc.bold(job.id)}`);
      await warnUnusableAgents([job]);
    });
}
