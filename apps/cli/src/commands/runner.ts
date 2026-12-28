import {
  AGENTS,
  RUNNER_LABELS,
  RUNNERS,
  isAgent,
  type AgentName,
  type Config,
  type RunnerName,
} from "@openmill/core";
import { Argument, Command, Option } from "commander";
import pc from "picocolors";
import { connect } from "../lib/connect.ts";
import {
  countByRunner,
  pickAgent,
  pickRunner,
  selectAgent,
  todoReminder,
  unfinishedOn,
  type Picked,
} from "../lib/runners.ts";
import { isInteractive, warn } from "../lib/ui.ts";

interface RunnerOptions {
  agent?: AgentName;
}

function describe({ runner, agent, model }: Config): string {
  return [
    `${pc.dim("runner:")} ${runner} (${RUNNER_LABELS[runner]})`,
    `${pc.dim("agent:")}  ${agent ?? "-"}${runner === "t3" && agent && !model ? pc.dim(" (needs a default model)") : ""}`,
  ].join("\n");
}

async function resolveAgent(chosen: AgentName | undefined, config: Config): Promise<AgentName> {
  const agent = chosen ?? config.agent;

  if (isAgent(agent)) {
    return agent;
  }

  if (!isInteractive()) {
    throw new Error(`Rex needs a default agent; pass --agent <${AGENTS.join("|")}>`);
  }

  return selectAgent();
}

async function switchRunner(requested: RunnerName, options: RunnerOptions): Promise<void> {
  const interactive = isInteractive();
  const pickedRunner = await pickRunner(requested, interactive);
  const runner = pickedRunner.value;

  const client = await connect();
  const { config: current } = await client.config.get();
  let pickedAgent: Picked<AgentName> | undefined;

  if (runner === "rex") {
    pickedAgent = await pickAgent(await resolveAgent(options.agent, current), interactive);
  }

  const agent = pickedAgent?.value;

  await client.runner.set({ runner, agent, allowMissing: pickedRunner.todo !== undefined });

  console.log(`new jobs run in ${RUNNER_LABELS[runner]}${agent ? ` with ${agent}` : ""}`);

  const { jobs } = await client.jobs.list();

  for (const [other, count] of countByRunner(jobs)) {
    if (other !== runner) {
      console.log(pc.dim(`${unfinishedOn(other, count)} will finish there`));
    }
  }

  const reminder = todoReminder(pickedRunner, pickedAgent);

  if (reminder) {
    warn(reminder);
  }
}

export function runnerCommand(): Command {
  return new Command("runner")
    .description("show or change where new jobs run")
    .addArgument(new Argument("[runner]", "where new jobs run").choices(RUNNERS))
    .addOption(new Option("--agent <name>", "default agent for Rex jobs").choices(AGENTS))
    .action(async (runner: RunnerName | undefined, options: RunnerOptions) => {
      if (options.agent && runner !== "rex") {
        throw new Error("--agent only works with openmill runner rex");
      }

      if (runner) {
        await switchRunner(runner, options);

        return;
      }

      const { config } = await (await connect()).config.get();

      console.log(describe(config));
    });
}
