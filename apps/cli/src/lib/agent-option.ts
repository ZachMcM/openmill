import { parseAgent, type ExecutionOverrides } from "@openmill/core";
import { Option } from "commander";
import { clearableValue, parseOption } from "./target.ts";
import { warn } from "./ui.ts";

interface ExecutionFlags extends ExecutionOverrides {
  provider?: string;
}

export function providerOption(): Option {
  return new Option("--provider <name>", "deprecated, use --agent")
    .argParser(parseOption(parseAgent))
    .conflicts("agent");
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
