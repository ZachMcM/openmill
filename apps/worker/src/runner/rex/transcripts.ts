import { glob } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AgentName } from "@openmill/core";
import { ANTIGRAVITY_DIR } from "./antigravity.ts";
import { exportOpenCodeSession } from "./opencode.ts";

const agentHome = (variable: string, folder: string) =>
  process.env[variable] ?? join(homedir(), folder);

// Agents don't document these layouts, so a file that isn't found must never be an error. The
// folders in between are named after the worktree or the date, and the ID alone is unique.
const LAYOUTS: Record<
  Exclude<AgentName, "opencode">,
  (sessionId: string) => { cwd: string; pattern: string }
> = {
  claude: (id) => ({
    cwd: agentHome("CLAUDE_CONFIG_DIR", ".claude"),
    pattern: `projects/*/${id}.jsonl`,
  }),
  codex: (id) => ({
    cwd: agentHome("CODEX_HOME", ".codex"),
    // Codex can continue a conversation in another file, whose name adds a second ID.
    pattern: `sessions/*/*/*/rollout-*-${id}{,_*}.jsonl`,
  }),
  pi: (id) => ({
    cwd: agentHome("PI_CODING_AGENT_DIR", ".pi/agent"),
    pattern: `sessions/*/*_${id}.jsonl`,
  }),
  grok: (id) => ({
    cwd: agentHome("GROK_HOME", ".grok"),
    pattern: `sessions/*/${id}/updates.jsonl`,
  }),
  agy: (id) => ({
    cwd: ANTIGRAVITY_DIR,
    pattern: `brain/${id}/.system_generated/logs/transcript.jsonl`,
  }),
};

export async function findTranscriptFile(
  agent: AgentName,
  sessionId: string,
  worktreePath: string,
): Promise<string | undefined> {
  if (agent === "opencode") {
    return exportOpenCodeSession(sessionId, worktreePath);
  }

  const { cwd, pattern } = LAYOUTS[agent](sessionId);

  const paths: string[] = [];

  for await (const path of glob(pattern, { cwd })) {
    paths.push(path);
  }

  // Only Codex can match more than once, and its paths sort by date.
  const latest = paths.toSorted().at(-1);

  return latest && join(cwd, latest);
}
