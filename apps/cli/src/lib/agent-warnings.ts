import { AGENTS, type RunnerName } from "@openmill/core";
import { verifyAgent } from "./runners.ts";
import { warn } from "./ui.ts";

interface AgentUse {
  runner: RunnerName;
  agent?: string;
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
