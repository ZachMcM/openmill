import {
  AGENTS,
  RUNNER_LABELS,
  RUNNERS,
  isAgent,
  resolveExecution,
  type AgentName,
  type Config,
  type RunnerName,
} from "@openmill/core";
import { Argument, Command, Option } from "commander";
import pc from "picocolors";
import { connect } from "../lib/connect.ts";
import { formatFields } from "../lib/output.ts";
import {
  countByRunner,
  pickAgent,
  pickRunner,
  selectAgent,
  todoReminder,
  unfinishedOn,
  type Picked,
} from "../lib/runners.ts";
import { reportRemoved, settingFields, warnProblem } from "../lib/settings.ts";
import { isInteractive, warn } from "../lib/ui.ts";

interface RunnerOptions {
  agent?: AgentName;
}

async function resolveAgent(chosen: AgentName | undefined, config: Config): Promise<AgentName> {
  const agent = chosen ?? resolveExecution(config, { runner: "rex" }).agent;

  if (isAgent(agent)) {
    return agent;
  }

  if (!isInteractive()) {
    throw new Error(`Rex needs an agent; pass --agent <${AGENTS.join("|")}>`);
  }

  return selectAgent(config.agent);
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

  const { config } = await client.runner.set({
    runner,
    agent,
    allowMissing: pickedRunner.todo !== undefined,
  });

  console.log(`new jobs run in ${RUNNER_LABELS[runner]}${agent ? ` with ${agent}` : ""}`);
  reportRemoved({ config: current }, { config }, runner === current.runner ? "agent" : "runner");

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

  warnProblem(config);
}

export function runnerCommand(): Command {
  return new Command("runner")
    .description("show or change where new jobs run")
    .addArgument(new Argument("[runner]", "where new jobs run").choices(RUNNERS))
    .addOption(new Option("--agent <name>", "default agent, only with rex").choices(AGENTS))
    .action(async (runner: RunnerName | undefined, options: RunnerOptions) => {
      if (options.agent && runner !== "rex") {
        throw new Error(
          "--agent only works with openmill runner rex; use openmill config set agent <name> instead",
        );
      }

      if (runner) {
        await switchRunner(runner, options);

        return;
      }

      const { config } = await (await connect()).config.get();

      console.log(formatFields(settingFields(config)));
      warnProblem(config);
    });
}
