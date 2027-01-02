import { randomUUID } from "node:crypto";
import type { AgentName } from "@openmill/core";
import type { SessionTarget } from "../types.ts";
import {
  launchAgent,
  resumeAgent,
  type Launch,
  type LaunchInput,
  type ResumeInput,
} from "./agents.ts";
import { findAntigravityConversation, isTrustedByAntigravity } from "./antigravity.ts";
import { findCodexSession } from "./codex.ts";
import { createOpenCodeSession, stopOpenCodeSession, updateOpenCodeSession } from "./opencode.ts";

// Finds the conversation of an agent that can't be given a session ID at launch.
export async function findConversation(
  agent: AgentName,
  worktreePath: string,
): Promise<string | undefined> {
  switch (agent) {
    case "codex":
      return findCodexSession(worktreePath);
    case "agy":
      return findAntigravityConversation(worktreePath);
    default:
      return undefined;
  }
}

// Stops a turn that can outlive its tab. The other agents run their turns in the tab.
export async function stopTurn({
  agent,
  agentSessionId,
}: Pick<SessionTarget, "agent" | "agentSessionId">): Promise<void> {
  if (agent === "opencode" && agentSessionId) {
    await stopOpenCodeSession(agentSessionId);
  }
}

// Trusting a repo in the agent covers its worktrees too.
export async function trustedWorktree(
  agent: AgentName,
  repoPath: string,
  worktreePath: string,
): Promise<string | undefined> {
  return agent === "agy" && (await isTrustedByAntigravity(repoPath)) ? worktreePath : undefined;
}

// Returns the command that starts a new conversation, after any setup the agent needs for it.
export async function newConversation(
  agent: AgentName,
  { worktreePath, ...input }: Omit<LaunchInput, "sessionId"> & { worktreePath: string },
): Promise<Launch> {
  const launch = launchAgent(agent, { ...input, sessionId: randomUUID() });

  if (agent === "opencode" && launch.agentSessionId) {
    await createOpenCodeSession(launch.agentSessionId, worktreePath, input);
  }

  return launch;
}

// Returns the command that continues a conversation, or undefined when it's known to be gone.
export async function continueConversation(
  agent: AgentName,
  input: ResumeInput,
): Promise<string[] | undefined> {
  if (agent === "opencode" && !(await updateOpenCodeSession(input.sessionId, input))) {
    return undefined;
  }

  return resumeAgent(agent, input);
}
