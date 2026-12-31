import {
  AGENTS,
  RUNNERS,
  parseAgent,
  parseEffort,
  parseModel,
  type AgentName,
  type ExecutionOverrides,
  type ParsedValue,
} from "@openmill/core";
import { Option, type Command } from "commander";
import { clearableValue, parseOption } from "./target.ts";
import { warn } from "./ui.ts";

type AgentFlag = AgentName | "default";

export interface ExecutionFlags extends Omit<ExecutionOverrides, "agent"> {
  agent?: AgentFlag;
  provider?: AgentFlag;
}

const EXECUTION_HELP = `
Runner, agent, model, and effort:
  Each one you leave out comes from the repo's config, then the global config.
  Every job needs an agent. Another agent drops the configured model and effort. Another
  model keeps the effort. "default" clears a configured value.`;

function parseAgentFlag(value: string): ParsedValue<AgentFlag> {
  return clearableValue(value) === null ? { ok: true, value: "default" } : parseAgent(value);
}

export function addAgentOptions(command: Command, work: string): Command {
  return command
    .option(
      "--agent <name>",
      `agent for ${work}: ${AGENTS.join(", ")}`,
      parseOption(parseAgentFlag),
    )
    .option(
      "--model <name>",
      `model for ${work}, passed as is to the agent`,
      parseOption(parseModel),
    )
    .option("--effort <level>", `effort for ${work}`, parseOption(parseEffort));
}

export function addExecutionOptions(command: Command, work: string): Command {
  command.addOption(new Option("--runner <name>", `where ${work} run`).choices(RUNNERS));

  return addAgentOptions(command, work)
    .addOption(
      new Option("--provider <name>", "deprecated, use --agent")
        .argParser(parseOption(parseAgentFlag))
        .conflicts("agent"),
    )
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
