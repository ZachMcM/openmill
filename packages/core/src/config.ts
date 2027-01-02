import {
  CONFIG_KEYS,
  REPO_CONFIG_KEYS,
  CLEARABLE_KEYS,
  LOCAL_SERVER,
  PUSH_MODES,
  parseConfigValue,
  parseRepoConfigValue,
  parseRunnerValue,
  isRecord,
  validateServerName,
  type RepoOnlyKey,
  type ParsedValue,
} from "./config-values.ts";
import { RUNNERS, runnerDescriptor, isRunner, type AgentName, type RunnerName } from "./runners.ts";
import {
  resolveExecution,
  type RunnerConfig,
  type RunnerConfigs,
  type ExecutionSettings,
} from "./execution.ts";
import { DEFAULT_PROMPTS, PROMPT_KINDS, type PromptKind } from "./prompts.ts";

export * from "./config-values.ts";

export const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;

export interface ServerProfile {
  ssh: string;
}

export type PushMode = (typeof PUSH_MODES)[number];

export const AGENT_LABELS: Record<AgentName, string> = {
  claude: "Claude Code",
  codex: "Codex",
  pi: "Pi",
  grok: "Grok Build",
  agy: "Antigravity",
};

export type PromptOverrides = Partial<Record<PromptKind, string>>;

// A null agent, model, or effort clears the inherited one.
export interface RepoConfig {
  runner?: RunnerName;
  runners?: RunnerConfigs;
  base?: string;
  worktree_setup?: string;
  concurrency?: number;
  trusted_bots?: string[];
  review_push?: PushMode;
  ci_push?: PushMode;
  followup_attempts?: number;
  prompts?: PromptOverrides;
}

export interface Config {
  setupComplete?: boolean;
  workerName?: string;
  activeServer: string;
  servers: Record<string, ServerProfile>;
  runner: RunnerName;
  runners: RunnerConfigs;
  concurrency: number;
  notify_desktop: boolean;
  trusted_bots: string[];
  review_push: PushMode;
  ci_push: PushMode;
  followup_attempts: number;
  prompts?: PromptOverrides;
  repos?: Record<string, RepoConfig>;
}

export const DEFAULT_CONFIG: Config = {
  runner: "rex",
  runners: {},
  concurrency: 2,
  notify_desktop: true,
  trusted_bots: [],
  review_push: "wait",
  ci_push: "auto",
  followup_attempts: 3,
  activeServer: LOCAL_SERVER,
  servers: {},
};

function parseFields<K extends string>(
  stored: Record<string, unknown>,
  keys: readonly K[],
  parse: (key: K, value: string | null) => ParsedValue<unknown>,
): Partial<Record<K, unknown>> {
  const fields: Partial<Record<K, unknown>> = {};

  for (const key of keys) {
    const raw = stored[key];

    if (raw === undefined) {
      continue;
    }

    const parsed = parse(key, raw === null ? null : String(raw));

    if (parsed.ok && parsed.value !== undefined) {
      fields[key] = parsed.value;
    }
  }

  return fields;
}

function parsePrompts(stored: unknown): PromptOverrides | undefined {
  if (!isRecord(stored)) {
    return undefined;
  }

  const prompts: PromptOverrides = {};

  for (const kind of PROMPT_KINDS) {
    const text = stored[kind];

    if (typeof text === "string" && text.trim() !== "") {
      prompts[kind] = text;
    }
  }

  return prompts;
}

function parseRepos(stored: unknown): Record<string, RepoConfig> | undefined {
  if (!isRecord(stored)) {
    return undefined;
  }

  const repos: Record<string, RepoConfig> = {};

  for (const [path, raw] of Object.entries(stored)) {
    if (!isRecord(raw)) {
      continue;
    }

    const repo = parseFields(raw, REPO_CONFIG_KEYS, parseRepoConfigValue) as RepoConfig;

    if (raw.runners) repo.runners = raw.runners as RunnerConfigs;

    const prompts = parsePrompts(raw.prompts);

    repos[path] = prompts ? { ...repo, prompts } : repo;
  }

  return repos;
}

function runnerBlock(name: RunnerName, fields: Record<string, unknown>): RunnerConfig {
  const block: RunnerConfig = {};

  for (const key of CLEARABLE_KEYS) {
    const value = fields[key];

    if (value === undefined) continue;

    const parsed =
      value === null || typeof value === "string" ? parseRunnerValue(name, key, value) : undefined;

    if (parsed?.ok) {
      block[key] = parsed.value;
    } else if (key === "agent" && runnerDescriptor(name).agents) {
      // A retired agent's model and effort are unsafe for a different agent.
      return {};
    }
  }

  return block;
}

// Flat settings without a named global runner belonged to T3 Code. Never
// assign those (or an unknown runner's settings) to the current default.
function migrateScope(raw: Record<string, unknown>, inherited?: RunnerName) {
  const { runner, runners, rex_worktree_setup, agent, model, effort, ...rest } = raw;
  const target = runner ?? inherited;
  const blocks: RunnerConfigs = {};

  for (const name of RUNNERS) {
    const nested = isRecord(runners) ? runners[name] : undefined;
    const legacy = target === name ? runnerBlock(name, { agent, model, effort }) : {};
    const block = isRecord(nested) ? runnerBlock(name, { ...legacy, ...nested }) : legacy;

    if (Object.keys(block).length) blocks[name] = block;
  }

  if (isRunner(runner)) rest.runner = runner;

  if (Object.keys(blocks).length) rest.runners = blocks;

  if (rest.worktree_setup === undefined && rex_worktree_setup !== undefined)
    rest.worktree_setup = rex_worktree_setup;

  return rest;
}

export function dropRetiredSettings(
  stored: Record<string, unknown>,
): Record<string, unknown> & Pick<Config, "runner"> {
  const runner = isRunner(stored.runner) ? stored.runner : undefined;
  const config = migrateScope(stored);

  delete config.worktree_setup;

  if (isRecord(stored.repos)) {
    config.repos = Object.fromEntries(
      Object.entries(stored.repos).map(([path, repo]) => [
        path,
        isRecord(repo) ? migrateScope(repo, runner) : repo,
      ]),
    );
  }

  return { ...config, runner: runner ?? DEFAULT_CONFIG.runner };
}

function parseServers(stored: unknown): Record<string, ServerProfile> {
  if (!isRecord(stored)) {
    return {};
  }

  const entries: Array<[string, ServerProfile]> = [];

  for (const [name, raw] of Object.entries(stored)) {
    const valid = validateServerName(name);

    if (!valid.ok || valid.value !== name || !isRecord(raw) || typeof raw.ssh !== "string") {
      continue;
    }

    const ssh = raw.ssh.trim();

    if (ssh !== "") {
      entries.push([name, { ssh }]);
    }
  }

  return Object.fromEntries(entries);
}

export function resolveConfig(raw: unknown): Config {
  const config: Config = { ...DEFAULT_CONFIG, servers: {}, runners: {} };

  if (!isRecord(raw)) {
    return config;
  }

  const stored = dropRetiredSettings(raw);

  Object.assign(config, parseFields(stored, CONFIG_KEYS, parseConfigValue));

  if (typeof stored.workerName !== "string") {
    delete config.workerName;
  }

  const servers = parseServers(stored.servers);

  config.servers = servers;
  config.activeServer =
    typeof stored.activeServer === "string" && Object.hasOwn(servers, stored.activeServer)
      ? stored.activeServer
      : LOCAL_SERVER;
  config.setupComplete =
    typeof stored.setupComplete === "boolean" ? stored.setupComplete : undefined;
  config.runner = stored.runner;

  if (stored.runners) config.runners = stored.runners as RunnerConfigs;

  config.prompts = parsePrompts(stored.prompts);
  config.repos = parseRepos(stored.repos);

  return config;
}

export type ResolvedRepoConfig = Omit<Config, "repos" | keyof ExecutionSettings> &
  ExecutionSettings &
  Pick<RepoConfig, RepoOnlyKey>;

export function resolveRepoConfig(config: Config, repoPath: string): ResolvedRepoConfig {
  const { repos, ...global } = config;
  const { prompts, runners: local, ...overrides } = repos?.[repoPath] ?? {};
  const runners = { ...global.runners };

  for (const runner of RUNNERS) {
    if (local?.[runner]) {
      const { agent, model, effort } = resolveExecution(global, { runner }, local[runner]);

      runners[runner] = runnerDescriptor(runner).agents
        ? { agent, model, effort }
        : { model, effort };
    }
  }

  const merged = { ...global, ...overrides, runners };

  return {
    ...merged,
    ...resolveExecution(merged),
    prompts: { ...global.prompts, ...prompts },
  };
}

export type PromptSource = "default" | "global" | "repo";

export function resolvePrompt(
  config: Config,
  kind: PromptKind,
  repoPath?: string,
): { text: string; source: PromptSource } {
  const repoText = repoPath === undefined ? undefined : config.repos?.[repoPath]?.prompts?.[kind];
  const globalText = config.prompts?.[kind];

  if (repoText !== undefined) {
    return { text: repoText, source: "repo" };
  }

  if (globalText !== undefined) {
    return { text: globalText, source: "global" };
  }

  return { text: DEFAULT_PROMPTS[kind], source: "default" };
}
