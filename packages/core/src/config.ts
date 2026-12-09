import { DEFAULT_PROMPTS, PROMPT_KINDS, type PromptKind } from "./prompts.ts";

export const AGENTS = ["claude", "codex"] as const;
export const CLAUDE_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export const PUSH_MODES = ["wait", "auto"] as const;
export const PERMISSION_MODES = ["auto", "bypass"] as const;
export const TERMINALS = ["rex", "herdr", "tmux"] as const;
export const SKILL_INSTALL_METHODS = ["symlink", "copy"] as const;
export const SKILL_TARGETS = ["claude", "codex", "antigravity"] as const;

export type AgentName = (typeof AGENTS)[number];
export type PushMode = (typeof PUSH_MODES)[number];
export type PermissionMode = (typeof PERMISSION_MODES)[number];
export type TerminalName = (typeof TERMINALS)[number];
export type SkillInstallMethod = (typeof SKILL_INSTALL_METHODS)[number];
export type SkillTarget = (typeof SKILL_TARGETS)[number];

export interface SkillInstallConfig {
  method: SkillInstallMethod;
  targets: SkillTarget[];
}

export type PromptOverrides = Partial<Record<PromptKind, string>>;

export interface RepoConfig {
  base?: string;
  concurrency?: number;
  provider?: string;
  model?: string;
  effort?: string;
  trusted_bots?: string[];
  review_push?: PushMode;
  ci_push?: PushMode;
  followup_attempts?: number;
  prompts?: PromptOverrides;
}

export interface Config {
  setupComplete?: boolean;
  concurrency: number;
  provider?: string;
  agent: AgentName;
  permission_mode: PermissionMode;
  terminal: TerminalName;
  model?: string;
  effort: string;
  notify_desktop: boolean;
  trusted_bots: string[];
  review_push: PushMode;
  ci_push: PushMode;
  followup_attempts: number;
  skills?: SkillInstallConfig;
  prompts?: PromptOverrides;
  repos?: Record<string, RepoConfig>;
}

export const CONFIG_KEYS = [
  "concurrency",
  "provider",
  "agent",
  "permission_mode",
  "terminal",
  "model",
  "effort",
  "notify_desktop",
  "trusted_bots",
  "review_push",
  "ci_push",
  "followup_attempts",
] as const;

export type ConfigKey = (typeof CONFIG_KEYS)[number];

export const REPO_CONFIG_KEYS = [
  "base",
  "concurrency",
  "provider",
  "model",
  "effort",
  "trusted_bots",
  "review_push",
  "ci_push",
  "followup_attempts",
] as const;

export type RepoConfigKey = (typeof REPO_CONFIG_KEYS)[number];

export const DEFAULT_CONFIG: Config = {
  concurrency: 2,
  agent: "claude",
  permission_mode: "auto",
  terminal: "rex",
  effort: "medium",
  notify_desktop: true,
  trusted_bots: [],
  review_push: "wait",
  ci_push: "auto",
  followup_attempts: 3,
};

export type ParsedValue<T> = { ok: true; value: T } | { ok: false; error: string };

export function isConfigKey(key: string): key is ConfigKey {
  return (CONFIG_KEYS as readonly string[]).includes(key);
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

export const parseAgent = parseOneOf("agent", AGENTS);
export const parsePermissionMode = parseOneOf("permission_mode", PERMISSION_MODES);
export const parseTerminal = parseOneOf("terminal", TERMINALS);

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
export const parseProvider = parseNonEmpty("provider");

export function parseConfigValue(key: ConfigKey, value: string): ParsedValue<Config[ConfigKey]> {
  switch (key) {
    case "concurrency":
      return parsePositiveInteger(key, value);
    case "provider":
      return parseProvider(value);
    case "agent":
      return parseAgent(value);
    case "permission_mode":
      return parsePermissionMode(value);
    case "terminal":
      return parseTerminal(value);
    case "model":
      return parseModel(value);
    case "effort":
      return parseEffort(value);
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
  return key === "base"
    ? parseNonEmpty("base")(value)
    : (parseConfigValue(key, value) as ParsedValue<RepoConfig[RepoConfigKey]>);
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

function parseSkills(stored: unknown): SkillInstallConfig | undefined {
  if (!isRecord(stored) || !Array.isArray(stored.targets)) {
    return undefined;
  }

  const method = SKILL_INSTALL_METHODS.find((candidate) => candidate === stored.method);
  const targets = SKILL_TARGETS.filter((target) => (stored.targets as unknown[]).includes(target));

  return method ? { method, targets } : undefined;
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
  config.skills = parseSkills(stored.skills);
  config.prompts = parsePrompts(stored.prompts);
  config.repos = parseRepos(stored.repos);

  if (config.agent === "claude" && !(CLAUDE_EFFORTS as readonly string[]).includes(config.effort)) {
    config.effort = DEFAULT_CONFIG.effort;
  }

  return config;
}

export type ResolvedRepoConfig = Omit<Config, "repos"> & { base?: string };

export function resolveRepoConfig(config: Config, repoPath: string): ResolvedRepoConfig {
  const { repos, ...global } = config;
  const { prompts, ...overrides } = repos?.[repoPath] ?? {};

  return { ...global, ...overrides, prompts: { ...global.prompts, ...prompts } };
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
  concurrency: { ...positiveInteger, description: "Jobs that can run at once." },
  provider: { ...nonEmptyString, description: "The agent provider, like claudeAgent." },
  model: { ...nonEmptyString, description: "Model passed to the agent." },
  effort: { ...nonEmptyString, description: "A reasoning effort the agent and model support." },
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
    agent: { enum: AGENTS, description: "The coding agent." },
    permission_mode: { enum: PERMISSION_MODES, description: "Agent permission mode." },
    terminal: { enum: TERMINALS, description: "Where job windows open." },
    notify_desktop: { type: "boolean", description: "Send desktop notifications." },
    skills: {
      type: "object",
      description: "How openmill installed its skills.",
      properties: {
        method: { enum: SKILL_INSTALL_METHODS },
        targets: { type: "array", items: { enum: SKILL_TARGETS }, uniqueItems: true },
      },
      required: ["method", "targets"],
      additionalProperties: false,
    },
    repos: {
      type: "object",
      description: "Overrides keyed by absolute repo path.",
      propertyNames: { pattern: "^/" },
      additionalProperties: {
        type: "object",
        properties: {
          base: { ...nonEmptyString, description: "Base branch for jobs with no dependency." },
          ...overridableProperties,
        },
        additionalProperties: false,
      },
    },
  },
  additionalProperties: false,
} as const;
