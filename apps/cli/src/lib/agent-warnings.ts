import { AGENTS, type Config, type RunnerName } from "@openmill/core";
import { verifyAgent } from "./runners.ts";
import { warn } from "./ui.ts";

interface AgentUse {
  runner: RunnerName;
  agent?: string | null;
}

export async function warnConfiguredAgent({
  config,
  repo,
}: {
  config: Config;
  repo?: { resolved: AgentUse };
}): Promise<void> {
  await warnUnusableAgents([repo?.resolved ?? config]);
}

export async function warnUnusableAgents(uses: readonly AgentUse[]): Promise<void> {
  const agents = AGENTS.filter((name) =>
    uses.some(({ runner, agent }) => runner === "rex" && agent === name),
  );

  for (const agent of agents) {
    try {
      await verifyAgent(agent);
    } catch (error) {
      warn((error as Error).message);
    }
  }
}
