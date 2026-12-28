import {
  AGENTS,
  RUNNERS,
  parseAgent,
  parseEffort,
  parseModel,
  type ExecutionOverrides,
} from "@openmill/core";
import { Option, type Command } from "commander";
import { clearableValue, parseOption } from "./target.ts";
import { warn } from "./ui.ts";

interface ExecutionFlags extends ExecutionOverrides {
  provider?: string;
}

const EXECUTION_HELP = `
Runner, agent, model, and effort:
  Each one you leave out comes from the repo's config, then the global config.
  Another runner drops the configured agent, model, and effort. Another agent drops the
  model and effort. Another model keeps the effort. "default" clears a configured value.
  Rex needs an agent. T3 Code uses its project defaults without one, needs a model with an
  agent, and needs both with an effort.`;

export function addExecutionOptions(command: Command, work: string): Command {
  return command
    .addOption(new Option("--runner <name>", `where ${work} run`).choices(RUNNERS))
    .option(
      "--agent <name>",
      `agent for ${work}: ${AGENTS.join(", ")}, or any provider instance ID on T3 Code`,
      parseOption(parseAgent),
    )
    .addOption(
      new Option("--provider <name>", "deprecated, use --agent")
        .argParser(parseOption(parseAgent))
        .conflicts("agent"),
    )
    .option(
      "--model <name>",
      `model for ${work}, passed as is to the runner or agent`,
      parseOption(parseModel),
    )
    .option("--effort <level>", `effort for ${work}`, parseOption(parseEffort))
    .addHelpText("after", EXECUTION_HELP);
}

// Commander turns a null from an option parser into an empty string, so "default" is read here.
export function executionOptions<T extends ExecutionFlags>({ provider, ...options }: T) {
  if (provider !== undefined) {
    warn("--provider is deprecated, use --agent");
  }

  const { agent = provider, model, effort } = options;

  return {
    ...options,
    agent: agent && clearableValue(agent),
    model: model && clearableValue(model),
    effort: effort && clearableValue(effort),
  };
}
