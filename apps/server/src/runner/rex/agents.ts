import { join } from "node:path";
import { AGENTS, type AgentName } from "@openmill/core";

const CODEX_PROFILE = "openmill";

interface AgentOptions {
  gitDir: string;
  gitCommonDir: string;
  model?: string | null;
  effort?: string | null;
}

export interface LaunchInput extends AgentOptions {
  prompt: string;
  sessionId: string;
}

export interface ResumeInput extends AgentOptions {
  sessionId: string;
  // Leaving it out reopens the conversation without starting a turn.
  message?: string;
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
function codexPermissions({ gitDir, gitCommonDir }: AgentOptions): string[] {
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

function claudeOptions({ model, effort }: AgentOptions): string[] {
  return [
    "--permission-mode",
    "auto",
    ...(model ? ["--model", model] : []),
    ...(effort ? ["--effort", effort] : []),
  ];
}

function codexOptions(options: AgentOptions): string[] {
  return [
    ...codexPermissions(options),
    ...(options.model ? ["--model", options.model] : []),
    ...(options.effort ? codexConfig("model_reasoning_effort", options.effort) : []),
  ];
}

interface Preset {
  launch(input: LaunchInput): Launch;
  resume(input: ResumeInput): string[];
}

const PRESETS: Record<AgentName, Preset> = {
  claude: {
    launch: ({ prompt, sessionId, ...options }) => ({
      command: ["claude", "--session-id", sessionId, ...claudeOptions(options), prompt],
      agentSessionId: sessionId,
    }),
    resume: ({ message, sessionId, ...options }) => [
      "claude",
      "--resume",
      sessionId,
      ...claudeOptions(options),
      ...(message === undefined ? [] : [message]),
    ],
  },
  codex: {
    launch: ({ prompt, ...options }) => ({
      command: ["codex", ...codexOptions(options), prompt],
    }),
    resume: ({ message, sessionId, ...options }) => [
      "codex",
      "resume",
      ...codexOptions(options),
      sessionId,
      ...(message === undefined ? [] : [message]),
    ],
  },
};

export function launchAgent(agent: AgentName, input: LaunchInput): Launch {
  return PRESETS[agent].launch(input);
}

export function resumeAgent(agent: AgentName, input: ResumeInput): string[] {
  return PRESETS[agent].resume(input);
}
