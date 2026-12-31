import { resolveExecution, type ExecutionSettings } from "./execution.ts";
import { DEFAULT_PROMPTS, PROMPT_KINDS, type PromptKind } from "./prompts.ts";

export const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export const PUSH_MODES = ["wait", "auto"] as const;

// The runners new jobs can use.
export const RUNNERS = ["rex"] as const;
// The agents openmill knows by name. On Rex, each name is the command that starts the agent.
export const AGENTS = ["claude", "codex", "pi", "grok", "agy"] as const;

export type PushMode = (typeof PUSH_MODES)[number];
export type RunnerName = (typeof RUNNERS)[number];
// Jobs from older versions can also be on T3 Code, which can't be selected any more.
export type RecordedRunner = RunnerName | "t3";
export type AgentName = (typeof AGENTS)[number];

export const RUNNER_LABELS: Record<RecordedRunner, string> = { t3: "T3 Code", rex: "Rex" };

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
  agent?: AgentName | null;
  model?: string | null;
  effort?: string | null;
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
  agent?: AgentName | null;
  model?: string | null;
  effort?: string | null;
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

// Keys that accept null, which clears an inherited value.
export const CLEARABLE_KEYS = ["agent", "model", "effort"] as const;

export type ClearableKey = (typeof CLEARABLE_KEYS)[number];

// Keys with no global value to fall back to.
export const REPO_ONLY_KEYS = ["base", "rex_worktree_setup"] as const;

export type RepoOnlyKey = (typeof REPO_ONLY_KEYS)[number];

export const DEFAULT_CONFIG: Config = {
  runner: "rex",
  concurrency: 2,
  notify_desktop: true,
  trusted_bots: [],
  review_push: "wait",
  ci_push: "auto",
  followup_attempts: 3,
};

export type ParsedValue<T> = { ok: true; value: T } | { ok: false; error: string };

export function isRunner(name: unknown): name is RunnerName {
  return (RUNNERS as readonly unknown[]).includes(name);
}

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

export function isClearableKey(key: string): key is ClearableKey {
  return (CLEARABLE_KEYS as readonly string[]).includes(key);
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

export function parseAgent(value: string): ParsedValue<AgentName> {
  return parseOneOf("agent", AGENTS)(value.trim());
}

function parseNull(key: ConfigKey | RepoConfigKey): ParsedValue<null> {
  return isClearableKey(key)
    ? { ok: true, value: null }
    : { ok: false, error: `${key} can't be null` };
}

export function parseConfigValue(
  key: ConfigKey,
  value: string | null,
): ParsedValue<Config[ConfigKey]> {
  if (value === null) {
    return parseNull(key);
  }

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
  value: string | null,
): ParsedValue<RepoConfig[RepoConfigKey]> {
  if (value === null) {
    return parseNull(key);
  }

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
    const prompts = parsePrompts(raw.prompts);

    repos[path] = prompts ? { ...repo, prompts } : repo;
  }

  return repos;
}

function omit(record: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> {
  return Object.fromEntries(Object.entries(record).filter(([key]) => !keys.includes(key)));
}

function dropUnusable(
  settings: Record<string, unknown>,
  usableRunner: boolean,
): Record<string, unknown> {
  if (!usableRunner) {
    return omit(settings, ["runner", ...CLEARABLE_KEYS]);
  }

  const agent = settings.agent ?? null;

  return agent === null || parseAgent(String(agent)).ok ? settings : omit(settings, CLEARABLE_KEYS);
}

// Removes the agent, model, and effort saved for T3 Code or for an agent openmill can't run, so
// they never reach another runner or agent. The runner used to default to T3 Code, so a config that
// doesn't name one gets the same treatment, and the result always names its runner.
export function dropRetiredSettings(
  stored: Record<string, unknown>,
): Record<string, unknown> & Pick<Config, "runner"> {
  const { runner, repos } = stored;
  const usable = isRunner(runner);
  const config = {
    ...dropUnusable(stored, usable),
    runner: usable ? runner : DEFAULT_CONFIG.runner,
  };

  if (!isRecord(repos)) {
    return config;
  }

  const kept = Object.entries(repos).map(([path, repo]) => [
    path,
    isRecord(repo)
      ? dropUnusable(repo, isRunner(repo.runner) || (usable && repo.runner !== "t3"))
      : repo,
  ]);

  return { ...config, repos: Object.fromEntries(kept) };
}

export function resolveConfig(raw: unknown): Config {
  const config: Config = { ...DEFAULT_CONFIG };

  if (!isRecord(raw)) {
    return config;
  }

  const stored = dropRetiredSettings(raw);

  Object.assign(config, parseFields(stored, CONFIG_KEYS, parseConfigValue));

  config.setupComplete =
    typeof stored.setupComplete === "boolean" ? stored.setupComplete : undefined;
  config.runner = stored.runner;
  config.prompts = parsePrompts(stored.prompts);
  config.repos = parseRepos(stored.repos);

  return config;
}

export type ResolvedRepoConfig = Omit<Config, "repos" | keyof ExecutionSettings> &
  ExecutionSettings &
  Pick<RepoConfig, RepoOnlyKey>;

export function resolveRepoConfig(config: Config, repoPath: string): ResolvedRepoConfig {
  const { repos, ...global } = config;
  const { prompts, ...overrides } = repos?.[repoPath] ?? {};

  return {
    ...global,
    ...overrides,
    ...resolveExecution(global, overrides),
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

const positiveInteger = { type: "integer", minimum: 1 } as const;
const nonEmptyString = { type: "string", minLength: 1 } as const;
const clearableString = { type: ["string", "null"], minLength: 1 } as const;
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
  runner: {
    enum: RUNNERS,
    description:
      "Where new jobs run. The global agent, model, and effort are ignored when the global runner is missing.",
  },
  agent: {
    enum: [...AGENTS, null],
    description:
      "Default agent for new jobs. Without one, each job has to name its agent. Null clears an inherited one. A repo that changes it doesn't inherit the global model or effort.",
  },
  model: {
    ...clearableString,
    description:
      "Default model for new jobs, passed as is to the agent. Null clears an inherited one. A repo that changes only this keeps the global effort.",
  },
  effort: {
    ...clearableString,
    description: "Default effort for new jobs. Null clears an inherited one.",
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
