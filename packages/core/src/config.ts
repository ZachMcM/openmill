import { DEFAULT_PROMPTS, PROMPT_KINDS, type PromptKind } from "./prompts.ts";

export const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export const PUSH_MODES = ["wait", "auto"] as const;

export const RUNNERS = ["t3", "rex"] as const;
// The agents openmill knows by name. On Rex, each name is the command that starts the agent.
export const AGENTS = ["claude", "codex", "pi", "grok", "agy"] as const;

export type PushMode = (typeof PUSH_MODES)[number];
export type RunnerName = (typeof RUNNERS)[number];
export type AgentName = (typeof AGENTS)[number];

export const RUNNER_LABELS: Record<RunnerName, string> = { t3: "T3 Code", rex: "Rex" };

export const AGENT_LABELS: Record<AgentName, string> = {
  claude: "Claude Code",
  codex: "Codex",
  pi: "Pi",
  grok: "Grok Build",
  agy: "Antigravity",
};

export type PromptOverrides = Partial<Record<PromptKind, string>>;

export interface RepoConfig {
  runner?: RunnerName;
  agent?: string;
  model?: string;
  effort?: string;
  base?: string;
  rex_worktree_setup?: string;
  concurrency?: number;
  trusted_bots?: string[];
  review_push?: PushMode;
  ci_push?: PushMode;
  followup_attempts?: number;
  prompts?: PromptOverrides;
}

export interface Config {
  setupComplete?: boolean;
  runner: RunnerName;
  // One of AGENTS, or on T3 Code any provider instance ID.
  agent?: string;
  model?: string;
  effort?: string;
  concurrency: number;
  notify_desktop: boolean;
  trusted_bots: string[];
  review_push: PushMode;
  ci_push: PushMode;
  followup_attempts: number;
  prompts?: PromptOverrides;
  repos?: Record<string, RepoConfig>;
}

export const CONFIG_KEYS = [
  "agent",
  "model",
  "effort",
  "concurrency",
  "notify_desktop",
  "trusted_bots",
  "review_push",
  "ci_push",
  "followup_attempts",
] as const;

export type ConfigKey = (typeof CONFIG_KEYS)[number];

export const REPO_CONFIG_KEYS = [
  "runner",
  "agent",
  "model",
  "effort",
  "base",
  "rex_worktree_setup",
  "concurrency",
  "trusted_bots",
  "review_push",
  "ci_push",
  "followup_attempts",
] as const;

export type RepoConfigKey = (typeof REPO_CONFIG_KEYS)[number];

// Keys with no global value to fall back to.
export const REPO_ONLY_KEYS = ["base", "rex_worktree_setup"] as const;

export type RepoOnlyKey = (typeof REPO_ONLY_KEYS)[number];

export const DEFAULT_CONFIG: Config = {
  runner: "t3",
  concurrency: 2,
  notify_desktop: true,
  trusted_bots: [],
  review_push: "wait",
  ci_push: "auto",
  followup_attempts: 3,
};

export type ParsedValue<T> = { ok: true; value: T } | { ok: false; error: string };

export function isAgent(name: string | null | undefined): name is AgentName {
  return (AGENTS as readonly (string | null | undefined)[]).includes(name);
}

export function unsupportedAgent(name: string | null | undefined): string {
  return `Rex can't run ${name ? `the agent "${name}"` : "a job without an agent"}; use one of ${AGENTS.join(", ")}`;
}

export function isConfigKey(key: string): key is ConfigKey {
  return (CONFIG_KEYS as readonly string[]).includes(key);
}

export function isRepoOnlyKey(key: string): key is RepoOnlyKey {
  return (REPO_ONLY_KEYS as readonly string[]).includes(key);
}

export function unknownConfigKey(key: string): string {
  if (isRepoOnlyKey(key)) {
    return `${key} can only be set per repo; pass --repo <path>`;
  }

  return key === "runner"
    ? `runner isn't a config key; use openmill runner <${RUNNERS.join("|")}>`
    : `unknown config key ${key}`;
}

export function isRepoConfigKey(key: string): key is RepoConfigKey {
  return (REPO_CONFIG_KEYS as readonly string[]).includes(key);
}

function parseOneOf<T extends string>(name: string, values: readonly T[]) {
  return (value: string): ParsedValue<T> =>
    (values as readonly string[]).includes(value)
      ? { ok: true, value: value as T }
      : { ok: false, error: `${name} must be one of ${values.join(", ")}` };
}

function parsePositiveInteger(name: string, value: string): ParsedValue<number> {
  const number = Number(value);

  return Number.isInteger(number) && number > 0
    ? { ok: true, value: number }
    : { ok: false, error: `${name} must be a positive integer` };
}

function parseNonEmpty(name: string) {
  return (value: string): ParsedValue<string> =>
    value.trim() === ""
      ? { ok: false, error: `${name} must not be empty` }
      : { ok: true, value: value.trim() };
}

export const parseModel = parseNonEmpty("model");
export const parseEffort = parseNonEmpty("effort");
export const parseAgent = parseNonEmpty("agent");

export function parseConfigValue(key: ConfigKey, value: string): ParsedValue<Config[ConfigKey]> {
  switch (key) {
    case "agent":
      return parseAgent(value);
    case "model":
      return parseModel(value);
    case "effort":
      return parseEffort(value);
    case "concurrency":
      return parsePositiveInteger(key, value);
    case "notify_desktop":
      return value === "true" || value === "false"
        ? { ok: true, value: value === "true" }
        : { ok: false, error: "notify_desktop must be true or false" };
    case "trusted_bots":
      return {
        ok: true,
        value: value
          .split(",")
          .map((login) => login.trim())
          .filter((login) => login !== ""),
      };
    case "review_push":
    case "ci_push":
      return parseOneOf(key, PUSH_MODES)(value);
    case "followup_attempts":
      return parsePositiveInteger(key, value);
  }
}

export function parseRepoConfigValue(
  key: RepoConfigKey,
  value: string,
): ParsedValue<RepoConfig[RepoConfigKey]> {
  switch (key) {
    case "base":
    case "rex_worktree_setup":
      return parseNonEmpty(key)(value);
    case "runner":
      return parseOneOf(key, RUNNERS)(value);
    default:
      return parseConfigValue(key, value) as ParsedValue<RepoConfig[RepoConfigKey]>;
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseFields<K extends string>(
  stored: Record<string, unknown>,
  keys: readonly K[],
  parse: (key: K, value: string) => ParsedValue<unknown>,
): Partial<Record<K, unknown>> {
  const fields: Partial<Record<K, unknown>> = {};

  for (const key of keys) {
    const raw = stored[key];

    if (raw === undefined || raw === null) {
      continue;
    }

    const parsed = parse(key, String(raw));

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
    const prompts = parsePrompts(raw.prompts);

    repos[path] = prompts ? { ...repo, prompts } : repo;
  }

  return repos;
}

export function resolveConfig(stored: unknown): Config {
  const config: Config = { ...DEFAULT_CONFIG };

  if (!isRecord(stored)) {
    return config;
  }

  Object.assign(config, parseFields(stored, CONFIG_KEYS, parseConfigValue));

  config.setupComplete =
    typeof stored.setupComplete === "boolean" ? stored.setupComplete : undefined;
  config.runner = RUNNERS.find((name) => name === stored.runner) ?? DEFAULT_CONFIG.runner;
  config.prompts = parsePrompts(stored.prompts);
  config.repos = parseRepos(stored.repos);

  return config;
}

export type ResolvedRepoConfig = Omit<Config, "repos"> & Pick<RepoConfig, RepoOnlyKey>;

export function resolveRepoConfig(config: Config, repoPath: string): ResolvedRepoConfig {
  const { repos, ...global } = config;
  const { prompts, ...overrides } = repos?.[repoPath] ?? {};

  return { ...global, ...overrides, prompts: { ...global.prompts, ...prompts } };
}

// A configured model and effort are meant for the configured runner and agent, so a job that picks
// another one doesn't get them.
export function modelDefaults(
  config: Pick<Config, "runner" | "agent" | "model" | "effort">,
  runner: RunnerName,
  agent?: string | null,
): { model?: string; effort?: string } {
  const otherAgent =
    runner === "rex" && agent && config.agent !== undefined && agent !== config.agent;

  return runner !== config.runner || otherAgent
    ? {}
    : { model: config.model, effort: config.effort };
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

const positiveInteger = { type: "integer", minimum: 1 } as const;
const nonEmptyString = { type: "string", minLength: 1 } as const;
const pushMode = { enum: PUSH_MODES } as const;

const promptsSchema = {
  type: "object",
  description: "Workflow instructions that replace the default prompts.",
  properties: {
    feature: { ...nonEmptyString, description: "Instructions for feature runs." },
    followup: { ...nonEmptyString, description: "Instructions for review and CI follow-ups." },
  },
  additionalProperties: false,
} as const;

const overridableProperties = {
  runner: { enum: RUNNERS, description: "Where new jobs run." },
  agent: {
    ...nonEmptyString,
    examples: AGENTS,
    description:
      "Default agent for new jobs. Rex takes only the listed names. T3 Code also takes a provider instance ID, and only uses the agent for jobs with a model.",
  },
  model: { ...nonEmptyString, description: "Default model for new jobs." },
  effort: {
    ...nonEmptyString,
    description:
      "Default effort for new jobs. T3 Code only uses it for jobs with an agent and a model.",
  },
  concurrency: { ...positiveInteger, description: "Jobs that can run at once." },
  trusted_bots: {
    type: "array",
    items: { type: "string" },
    description: "Bot logins whose reviews count.",
  },
  review_push: {
    ...pushMode,
    description: "Push mode for review follow-ups and conflict runs.",
  },
  ci_push: { ...pushMode, description: "Push mode for CI follow-ups." },
  followup_attempts: {
    ...positiveInteger,
    description: "Follow-up runs on the same problem before the job needs you.",
  },
  prompts: promptsSchema,
} as const;

export const CONFIG_JSON_SCHEMA = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  title: "openmill config",
  type: "object",
  properties: {
    $schema: { type: "string" },
    setupComplete: { type: "boolean", description: "Whether openmill install finished." },
    ...overridableProperties,
    notify_desktop: { type: "boolean", description: "Send desktop notifications." },
    repos: {
      type: "object",
      description: "Overrides keyed by absolute repo path.",
      propertyNames: { pattern: "^/" },
      additionalProperties: {
        type: "object",
        properties: {
          base: { ...nonEmptyString, description: "Base branch for jobs with no dependency." },
          rex_worktree_setup: {
            ...nonEmptyString,
            description:
              "Shell command that sets up each new Rex worktree before the agent starts.",
          },
          ...overridableProperties,
        },
        additionalProperties: false,
      },
    },
  },
  additionalProperties: false,
} as const;
