import * as p from "@clack/prompts";
import { parseAgent, parseEffort, parseModel, type AgentName } from "@openmill/core";
import { Command } from "commander";
import pc from "picocolors";
import { executionOptions } from "../lib/agent-option.ts";
import { AGENT_OPTIONS } from "../lib/config-prompts.ts";
import { resolveJob } from "../lib/job-picker.ts";
import { parseOption } from "../lib/target.ts";
import { answer, isInteractive, state } from "../lib/ui.ts";

const HANDOFF_HELP = `
The job keeps its worktree, branch, and PR. A question it was waiting on is dropped.
Another agent starts a new session, and is told where to find the old one's transcript. It doesn't
inherit the job's model or effort. Naming the job's own agent resumes its conversation with the new
model or effort. "default" clears a saved one.`;

interface HandoffFlags {
  model?: string;
  effort?: string;
}

async function pickAgent(id: string): Promise<AgentName> {
  return answer(
    await p.select<AgentName>({
      message: `Which agent should continue ${id}?`,
      options: AGENT_OPTIONS,
    }),
  );
}

export function handoffCommand(): Command {
  return new Command("handoff")
    .description("have another agent continue a failed or needs_input job")
    .argument("[id]")
    .argument("[agent]", "agent that takes over", parseOption(parseAgent))
    .option("--model <name>", "model for the rest of the job", parseOption(parseModel))
    .option("--effort <level>", "effort for the rest of the job", parseOption(parseEffort))
    .addHelpText("after", HANDOFF_HELP)
    .action(async (id: string | undefined, named: AgentName | undefined, flags: HandoffFlags) => {
      if (id !== undefined && named === undefined && !isInteractive()) {
        throw new Error("missing required argument 'agent'");
      }

      const resolved = await resolveJob(id, "hand off");

      if (!resolved) {
        return;
      }

      const { client, job } = resolved;
      const agent = named ?? (await pickAgent(job.id));
      const { model, effort } = executionOptions(flags);
      const result = await client.jobs.handoff(job.id, job.selector, { agent, model, effort });

      console.log(`${pc.bold(job.id)} is ${state(result.state)}`);

      if (result.transcriptMissing) {
        console.log(
          pc.dim(`the old transcript can't be found, so ${agent} only has the worktree to go on`),
        );
      }
    });
}
