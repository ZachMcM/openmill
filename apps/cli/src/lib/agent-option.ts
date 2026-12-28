import { parseAgent } from "@openmill/core";
import { Option } from "commander";
import { parseOption } from "./target.ts";
import { warn } from "./ui.ts";

interface ProviderAlias {
  agent?: string;
  provider?: string;
}

export function providerOption(): Option {
  return new Option("--provider <name>", "deprecated, use --agent")
    .argParser(parseOption(parseAgent))
    .conflicts("agent");
}

export function withAgent<T extends ProviderAlias>({ provider, ...options }: T) {
  if (provider === undefined) {
    return options;
  }

  warn("--provider is deprecated, use --agent");

  return { ...options, agent: provider };
}
