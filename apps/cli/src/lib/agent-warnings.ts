import type { Config, RunnerName } from "@openmill/core";
import { verifyAgent } from "./runners.ts";
import { warn } from "./ui.ts";

interface AgentUse {
  runner: RunnerName;
  agent?: string | null;
}

interface ConfiguredAgent extends AgentUse {
  model?: string;
}

export async function warnConfiguredAgent({
  config,
  repo,
}: {
  config: Config;
  repo?: { resolved: ConfiguredAgent };
}): Promise<void> {
  const { runner, agent, model }: ConfiguredAgent = repo?.resolved ?? config;

  if (runner === "t3" && agent && !model) {
    warn(
      "T3 Code only uses the default agent for jobs with a model; set one with openmill config set model <name>, or pass --model",
    );
  }

  await warnUnusableAgents([{ runner, agent }]);
}

export async function warnUnusableAgents(uses: readonly AgentUse[]): Promise<void> {
  const agents = new Set(
    uses.flatMap(({ runner, agent }) => (runner === "rex" && agent ? agent : [])),
  );

  for (const agent of agents) {
    try {
      await verifyAgent(agent);
    } catch (error) {
      warn((error as Error).message);
    }
  }
}
