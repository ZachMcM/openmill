import { resolve } from "node:path";
import { parseAdoptTarget, validateJobId, resolveExecution } from "@openmill/core";
import { Command } from "commander";
import pc from "picocolors";
import { addExecutionOptions, executionOptions, type ExecutionFlags } from "../lib/agent-option.ts";
import { connect } from "../lib/connect.ts";
import { readConfigSnapshot } from "../lib/config-prompts.ts";
import { settingsLabel, warnUnusableAgents } from "../lib/settings.ts";
import { collectOption, parseDeps } from "../lib/target.ts";
import { spin, state } from "../lib/ui.ts";

interface AdoptOptions extends ExecutionFlags {
  id?: string;
  deps: string[];
  repo?: string;
  base?: string;
}

export function adoptCommand(): Command {
  const command = new Command("adopt")
    .description("adopt an existing open GitHub PR or branch into openmill")
    .argument("[target]", "GitHub PR URL, PR number, or branch name (default: current branch)")
    .option("--id <id>", "job ID (auto-derived from the branch or PR if omitted)")
    .option(
      "--deps <ids>",
      "dependency job IDs to stack on top of (comma-separated or repeated)",
      collectOption,
      [],
    )
    .option("--repo <path>", "target repo (default: the git root of the current directory)")
    .option("--base <branch>", "base branch when adopting a branch with no open PR and no --deps");

  return addExecutionOptions(command, "follow-ups and restacks").action(
    async (target: string | undefined, flags: AdoptOptions) => {
      const options = executionOptions(flags);

      if (target !== undefined) {
        const parsed = parseAdoptTarget(target);

        if (!parsed.ok) {
          throw new Error(parsed.error);
        }
      }

      let id: string | undefined;

      if (options.id !== undefined) {
        const valid = validateJobId(options.id);

        if (!valid.ok) {
          throw new Error(valid.error);
        }

        id = valid.value;
      }

      const dependsOn = parseDeps(options.deps);

      if (options.runner) {
        const { config, repo } = await readConfigSnapshot(options.repo ?? process.cwd());
        const settings = resolveExecution(repo?.resolved ?? config, options);

        console.log(pc.dim(settingsLabel(settings)));
      }

      const client = await connect();
      const label = target ?? "current branch";
      const job = await spin(`adopting ${label}`, () =>
        client.jobs.adopt({
          rexBlock: process.env.REX_BLOCK,
          repo: resolve(options.repo ?? process.cwd()),
          target,
          id,
          dependsOn,
          base: options.base,
          runner: options.runner,
          agent: options.agent,
          model: options.model,
          effort: options.effort,
        }),
      );
      const details = [
        `${job.branch} -> ${job.prBaseBranch}`,
        job.prUrl ?? "waiting for an open PR",
        job.dependsOn.length > 0 ? `deps: ${job.dependsOn.join(", ")}` : undefined,
      ].filter((part): part is string => part !== undefined);

      console.log(
        `${pc.green("adopted")} ${pc.bold(job.id)} ${state(job.state)} ${pc.dim(`(${details.join(", ")})`)}`,
      );
      await warnUnusableAgents([job]);
    },
  );
}
