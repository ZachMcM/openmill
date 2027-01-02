import * as p from "@clack/prompts";
import {
  AGENT_LABELS,
  RUNNERS,
  isAgent,
  parseEffort,
  parseModel,
  runnerDescriptor,
  runnerRequiresAgent,
  type RunnerName,
} from "@openmill/core";
import { Command, Option } from "commander";
import pc from "picocolors";
import { executionOptions } from "../lib/agent-option.ts";
import { resolveJob } from "../lib/job-picker.ts";
import { parseOption } from "../lib/target.ts";
import { answer, isInteractive, state } from "../lib/ui.ts";

const HANDOFF_HELP = `
The job keeps its worktree, branch, and PR. A question it was waiting on is dropped.
Changing the runner or agent starts a new session with the old transcript location.
A new runner uses its configured defaults. Changing just the agent clears model and effort.
Keeping both resumes the conversation with the new
model or effort. "default" clears a saved one.`;

interface HandoffFlags {
  runner?: RunnerName;
  model?: string;
  effort?: string;
}

async function pickAgent(id: string, agents: readonly string[]): Promise<string> {
  return answer(
    await p.select<string>({
      message: `Which agent should continue ${id}?`,
      options: agents.map((value) => ({
        value,
        label: isAgent(value) ? AGENT_LABELS[value] : value,
      })),
    }),
  );
}

export function handoffCommand(): Command {
  return new Command("handoff")
    .description("have another agent continue a failed or needs_input job")
    .argument("[id]")
    .argument("[agent]", "agent that takes over")
    .addOption(new Option("--runner <name>", "runner that takes over").choices(RUNNERS))
    .option("--model <name>", "model for the rest of the job", parseOption(parseModel))
    .option("--effort <level>", "effort for the rest of the job", parseOption(parseEffort))
    .addHelpText("after", HANDOFF_HELP)
    .action(async (id: string | undefined, named: string | undefined, flags: HandoffFlags) => {
      if (
        id !== undefined &&
        named === undefined &&
        flags.runner === undefined &&
        !isInteractive() &&
        RUNNERS.every(runnerRequiresAgent)
      ) {
        throw new Error("missing required argument 'agent'");
      }

      const resolved = await resolveJob(id, "hand off");

      if (!resolved) {
        return;
      }

      const { client, job } = resolved;
      let agent = named;

      if (agent === undefined) {
        const current =
          "runner" in job ? job.runner : (await client.jobs.get(job.id, job.selector)).runner;
        const runner = flags.runner ?? current;
        const { agents, requiresAgent } = runnerDescriptor(runner);

        if (agents && requiresAgent && runner === current) {
          if (!isInteractive()) {
            throw new Error("missing required argument 'agent'");
          }

          agent = await pickAgent(job.id, agents);
        }
      }

      const { model, effort } = executionOptions(flags);
      const result = await client.jobs.handoff(job.id, job.selector, {
        runner: flags.runner,
        agent,
        model,
        effort,
      });

      console.log(`${pc.bold(job.id)} is ${state(result.state)}`);

      if (result.transcriptMissing) {
        console.log(
          pc.dim(
            `the old transcript can't be found, so ${agent ?? "the new runner"} only has the worktree to go on`,
          ),
        );
      }
    });
}
