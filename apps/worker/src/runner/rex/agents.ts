import { homedir } from "node:os";
import { join } from "node:path";
import {
  AGENTS,
  agentModelError,
  isAgent,
  supportedAgentVersion,
  unsupportedAgent,
  type AgentName,
  type ExecutionSettings,
} from "@openmill/core";
import { exec } from "../../sys/exec.ts";
import { openCodeSessionId, requireOpenCodeService } from "./opencode.ts";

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

export function validateRexSettings({ agent, model }: ExecutionSettings): string | undefined {
  if (agent === null) {
    return `Rex needs an agent for this job; pass --agent <${AGENTS.join("|")}>, or set a default with openmill config set agent <name>`;
  }

  return isAgent(agent) ? agentModelError(agent, model) : unsupportedAgent(agent);
}

export function requireAgent(name: string | null | undefined): AgentName {
  if (!isAgent(name)) {
    throw new Error(unsupportedAgent(name));
  }

  return name;
}

export async function checkAgent(agent: AgentName): Promise<void> {
  const output = await exec(agent, ["--version"], homedir()).catch((error: unknown) => {
    throw new Error(`${agent} isn't on the openmill server's PATH or isn't responding`, {
      cause: error,
    });
  });

  supportedAgentVersion(agent, output);

  if (agent === "opencode") {
    await requireOpenCodeService();
  }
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

// The model and effort are saved in the session instead. Don't add --standalone: when OpenCode's
// background service starts, it resumes every unfinished turn, even one another server is running.
function openCodeCommand(sessionId: string, prompt?: string): string[] {
  return [
    "opencode",
    "--auto",
    "--session",
    sessionId,
    ...(prompt === undefined ? [] : ["--prompt", prompt]),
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
  // The key that stops a turn, when it isn't Escape.
  interruptKey?: string;
  // Set when the agent only fills in the prompt it's opened with, so it still needs an Enter.
  needsSubmit?: boolean;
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
    interruptKey: "ctrl+c",
  },
  opencode: {
    launch: ({ prompt, sessionId }) => {
      const agentSessionId = openCodeSessionId(sessionId);

      return { command: openCodeCommand(agentSessionId, prompt), agentSessionId };
    },
    resume: ({ message, sessionId }) => openCodeCommand(sessionId, message),
    needsSubmit: true,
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

export function interruptKey(agent: AgentName): string {
  return PRESETS[agent].interruptKey ?? "escape";
}

export function needsSubmit(agent: AgentName): boolean {
  return PRESETS[agent].needsSubmit ?? false;
}
