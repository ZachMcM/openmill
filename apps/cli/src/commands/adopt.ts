import { resolve } from "node:path";
import {
  AGENTS,
  parseAdoptTarget,
  parseEffort,
  parseModel,
  parseAgent,
  RUNNERS,
  validateJobId,
  type ExecutionOverrides,
} from "@openmill/core";
import { Command, Option } from "commander";
import pc from "picocolors";
import { executionOptions, providerOption } from "../lib/agent-option.ts";
import { warnUnusableAgents } from "../lib/agent-warnings.ts";
import { connect } from "../lib/connect.ts";
import { collectOption, parseDeps, parseOption } from "../lib/target.ts";
import { spin, state } from "../lib/ui.ts";

interface AdoptOptions extends ExecutionOverrides {
  id?: string;
  deps: string[];
  repo?: string;
  base?: string;
  provider?: string;
}

export function adoptCommand(): Command {
  return new Command("adopt")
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
    .option("--base <branch>", "base branch when adopting a branch with no open PR and no --deps")
    .addOption(
      new Option(
        "--runner <name>",
        "where follow-ups and restacks run (default: the repo's or global runner)",
      ).choices(RUNNERS),
    )
    .option(
      "--agent <name>",
      `agent for follow-ups and restacks: ${AGENTS.join(", ")}, or a provider instance ID on T3 Code (needs a model there); "default" clears the configured one`,
      parseOption(parseAgent),
    )
    .addOption(providerOption())
    .option(
      "--model <name>",
      'model for follow-ups and restacks; "default" clears the configured one',
      parseOption(parseModel),
    )
    .option(
      "--effort <level>",
      'effort for follow-ups and restacks (needs an agent and a model on T3 Code); "default" clears the configured one',
      parseOption(parseEffort),
    )
    .action(async (target: string | undefined, flags: AdoptOptions) => {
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
      await warnUnusableAgents([{ runner: job.runner, agent: job.agent }]);
    });
}
