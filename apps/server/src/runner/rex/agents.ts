import { join } from "node:path";
import { AGENTS, type AgentName } from "@openmill/core";

const CODEX_PROFILE = "openmill";

export interface LaunchInput {
  prompt: string;
  sessionId: string;
  gitDir: string;
  gitCommonDir: string;
  model?: string;
  effort?: string;
}

export interface Launch {
  command: string[];
  agentSessionId?: string;
}

export function isAgent(name: string | null | undefined): name is AgentName {
  return (AGENTS as readonly (string | null | undefined)[]).includes(name);
}

export function unsupportedAgent(name: string | null | undefined): string {
  return `Rex can't run ${name ? `the agent "${name}"` : "a job without an agent"}; use one of ${AGENTS.join(", ")}`;
}

export function requireAgent(name: string | null | undefined): AgentName {
  if (!isAgent(name)) {
    throw new Error(unsupportedAgent(name));
  }

  return name;
}

function toml(value: unknown): string {
  if (typeof value === "object" && value !== null) {
    const entries = Object.entries(value).map(
      ([key, item]) => `${JSON.stringify(key)}=${toml(item)}`,
    );

    return `{${entries.join(",")}}`;
  }

  return JSON.stringify(value);
}

function codexConfig(key: string, value: unknown): string[] {
  return ["-c", `${key}=${toml(value)}`];
}

// The workspace sandbox keeps a worktree's git data read-only because it lives under the main
// repo's .git, so every commit would need approval without these write rules.
function codexPermissions({ gitDir, gitCommonDir }: LaunchInput): string[] {
  return [
    "--ask-for-approval",
    "on-request",
    ...codexConfig("approvals_reviewer", "auto_review"),
    ...codexConfig("default_permissions", CODEX_PROFILE),
    ...codexConfig(`permissions.${CODEX_PROFILE}.extends`, ":workspace"),
    ...codexConfig(`permissions.${CODEX_PROFILE}.filesystem`, {
      [gitCommonDir]: "write",
      [gitDir]: "write",
      [join(gitCommonDir, "hooks")]: "read",
    }),
    ...codexConfig(`permissions.${CODEX_PROFILE}.network.enabled`, true),
  ];
}

const PRESETS: Record<AgentName, (input: LaunchInput) => Launch> = {
  claude: ({ prompt, sessionId, model, effort }) => ({
    command: [
      "claude",
      "--permission-mode",
      "auto",
      "--session-id",
      sessionId,
      ...(model ? ["--model", model] : []),
      ...(effort ? ["--effort", effort] : []),
      prompt,
    ],
    agentSessionId: sessionId,
  }),
  codex: (input) => ({
    command: [
      "codex",
      ...codexPermissions(input),
      ...(input.model ? ["--model", input.model] : []),
      ...(input.effort ? codexConfig("model_reasoning_effort", input.effort) : []),
      input.prompt,
    ],
  }),
};

export function launchAgent(agent: AgentName, input: LaunchInput): Launch {
  return PRESETS[agent](input);
}
