import { join } from "node:path";
import { AGENT_LABELS, AGENTS, type AgentName } from "@openmill/core";

const CODEX_PROFILE = "openmill";

interface AgentOptions {
  gitDir: string;
  gitCommonDir: string;
  // Set when the agent should skip its trust prompt for this folder.
  trustedPath?: string;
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

export function agentSettingsError(
  agent: AgentName,
  { model, effort }: Pick<AgentOptions, "model" | "effort">,
): string | undefined {
  return agent === "opencode" && effort && !model
    ? `${AGENT_LABELS.opencode} sets the effort as part of the model, so --effort needs --model`
    : undefined;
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

function modelOptions({ model, effort }: AgentOptions, effortFlag = "--effort"): string[] {
  return [...(model ? ["--model", model] : []), ...(effort ? [effortFlag, effort] : [])];
}

function autoModeOptions(options: AgentOptions): string[] {
  return ["--permission-mode", "auto", ...modelOptions(options)];
}

function codexOptions(options: AgentOptions): string[] {
  return [
    ...codexPermissions(options),
    ...(options.model ? ["--model", options.model] : []),
    ...(options.effort ? codexConfig("model_reasoning_effort", options.effort) : []),
  ];
}

function piOptions(options: AgentOptions): string[] {
  return modelOptions(options, "--thinking");
}

// OpenCode has no model flag. Its background server outlives the tab and doesn't read this
// environment, so each job runs its own server with --standalone.
function opencodeCommand({ model, effort }: AgentOptions): string[] {
  const config = JSON.stringify({ model: effort ? `${model}#${effort}` : model });

  return [
    ...(model ? ["env", `OPENCODE_CONFIG_CONTENT=${config}`] : []),
    "opencode",
    "--standalone",
    "--auto",
  ];
}

function agyOptions({ trustedPath, ...options }: AgentOptions): string[] {
  return [
    "--mode",
    "auto",
    ...modelOptions(options),
    ...(trustedPath ? ["--settings", JSON.stringify({ trustedWorkspaces: [trustedPath] })] : []),
  ];
}

interface Preset {
  launch(input: LaunchInput): Launch;
  resume(input: ResumeInput): string[];
  // The keys that stop a turn, when it isn't a single Escape.
  interruptKeys?: string[];
}

const PRESETS: Record<AgentName, Preset> = {
  claude: {
    launch: ({ prompt, sessionId, ...options }) => ({
      command: ["claude", "--session-id", sessionId, ...autoModeOptions(options), prompt],
      agentSessionId: sessionId,
    }),
    resume: ({ message, sessionId, ...options }) => [
      "claude",
      "--resume",
      sessionId,
      ...autoModeOptions(options),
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
  pi: {
    launch: ({ prompt, sessionId, ...options }) => ({
      command: ["pi", "--session-id", sessionId, ...piOptions(options), prompt],
      agentSessionId: sessionId,
    }),
    // --session exits when the session is missing, while --session-id would start an empty one.
    resume: ({ message, sessionId, ...options }) => [
      "pi",
      "--session",
      sessionId,
      ...piOptions(options),
      ...(message === undefined ? [] : [message]),
    ],
  },
  grok: {
    launch: ({ prompt, sessionId, ...options }) => ({
      command: ["grok", "--session-id", sessionId, ...autoModeOptions(options), prompt],
      agentSessionId: sessionId,
    }),
    resume: ({ message, sessionId, ...options }) => [
      "grok",
      "--resume",
      sessionId,
      ...autoModeOptions(options),
      ...(message === undefined ? [] : [message]),
    ],
    interruptKeys: ["ctrl+c"],
  },
  opencode: {
    launch: ({ prompt, sessionId, ...options }) => {
      const agentSessionId = `ses_${sessionId.replaceAll("-", "")}`;

      return {
        command: [...opencodeCommand(options), "--session", agentSessionId, "--prompt", prompt],
        agentSessionId,
      };
    },
    resume: ({ message, sessionId, ...options }) => [
      ...opencodeCommand(options),
      "--session",
      sessionId,
      ...(message === undefined ? [] : ["--prompt", message]),
    ],
    interruptKeys: ["escape", "escape"],
  },
  agy: {
    launch: ({ prompt, ...options }) => ({
      command: ["agy", ...agyOptions(options), "--prompt-interactive", prompt],
    }),
    resume: ({ message, sessionId, ...options }) => [
      "agy",
      "--conversation",
      sessionId,
      ...agyOptions(options),
      ...(message === undefined ? [] : ["--prompt-interactive", message]),
    ],
  },
};

export function launchAgent(agent: AgentName, input: LaunchInput): Launch {
  return PRESETS[agent].launch(input);
}

export function resumeAgent(agent: AgentName, input: ResumeInput): string[] {
  return PRESETS[agent].resume(input);
}

export function interruptKeys(agent: AgentName): string[] {
  return PRESETS[agent].interruptKeys ?? ["escape"];
}
