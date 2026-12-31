import { readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  CLEARABLE_KEYS,
  CONFIG_JSON_SCHEMA,
  dropRetiredSettings,
  isRecord,
  resolveConfig,
  resolvePrompt,
  resolveRepoConfig,
  type Config,
  type ClearableKey,
  type ConfigKey,
  type PromptKind,
  type PromptSource,
  type RepoConfig,
  type RepoConfigKey,
  type ResolvedRepoConfig,
} from "@openmill/core";

type Stored = Record<string, unknown>;

type SetupFields = Pick<Partial<Config>, "setupComplete" | "runner" | "agent">;

export interface RepoConfigView {
  path: string;
  overrides: RepoConfig;
  resolved: ResolvedRepoConfig;
}

export interface PromptView {
  kind: PromptKind;
  text: string;
  source: PromptSource;
}

export interface ConfigReader {
  get(): Config;
}

export interface ConfigStore extends ConfigReader {
  getRepo(repoPath: string): RepoConfigView;
  getPrompt(kind: PromptKind, repoPath?: string): PromptView;
  set(key: ConfigKey, value: Config[ConfigKey] | undefined): Promise<Config>;
  setRepo(repoPath: string, key: RepoConfigKey, value: RepoConfig[RepoConfigKey]): Promise<Config>;
  setPrompt(kind: PromptKind, value: string | undefined, repoPath?: string): Promise<PromptView>;
  setSetup(fields: SetupFields): Promise<Config>;
}

export interface ConfigStoreOptions {
  // Runs after global and repo config writes, but not after prompt or setup writes.
  onChange?: () => void;
}

const SCHEMA_FILE = "config.schema.json";

export async function createConfigStore(
  path: string,
  { onChange = () => {} }: ConfigStoreOptions = {},
): Promise<ConfigStore> {
  let config = await readConfig(path);

  return {
    get: () => config,

    getRepo: (repoPath) => ({
      path: repoPath,
      overrides: config.repos?.[repoPath] ?? {},
      resolved: resolveRepoConfig(config, repoPath),
    }),

    getPrompt: (kind, repoPath) => ({ kind, ...resolvePrompt(config, kind, repoPath) }),

    async set(key, value) {
      config = await writeConfigValue(path, key, value);
      onChange();

      return config;
    },

    async setRepo(repoPath, key, value) {
      config = await writeRepoConfigValue(path, repoPath, key, value);
      onChange();

      return config;
    },

    async setPrompt(kind, value, repoPath) {
      config = await writePromptOverride(path, kind, value, repoPath);

      return { kind, ...resolvePrompt(config, kind, repoPath) };
    },

    async setSetup(fields) {
      config = await writeSetupFields(path, fields);

      return config;
    },
  };
}

export async function readConfig(path: string): Promise<Config> {
  return resolveConfig(await readStored(path));
}

export async function ensureConfigSchema(schemaPath: string): Promise<void> {
  await writeFile(schemaPath, `${JSON.stringify(CONFIG_JSON_SCHEMA, null, 2)}\n`);
}

export function writeConfigValue(
  path: string,
  key: ConfigKey,
  value: Config[ConfigKey] | undefined,
): Promise<Config> {
  return update(path, (stored) => setFields(stored, { [key]: value }));
}

export function writeRepoConfigValue(
  path: string,
  repoPath: string,
  key: RepoConfigKey,
  value: RepoConfig[RepoConfigKey],
): Promise<Config> {
  return update(path, (stored) => setFields(stored, { [key]: value }, repoPath));
}

export function writePromptOverride(
  path: string,
  kind: PromptKind,
  value: string | undefined,
  repoPath?: string,
): Promise<Config> {
  const owner = repoPath === undefined ? [] : ["repos", repoPath];

  return update(path, (stored) => setIn(stored, [...owner, "prompts", kind], value));
}

export function writeSetupFields(path: string, fields: SetupFields): Promise<Config> {
  return update(path, (stored) => setFields(stored, fields));
}

// Sets fields globally or for one repo. An agent, model, or effort saved in the same place is removed
// when it belonged to a runner or agent that this replaces.
function setFields(stored: Stored, fields: Partial<Stored>, repoPath?: string): void {
  const owner = repoPath === undefined ? [] : ["repos", repoPath];
  const settings = () => {
    const config = resolveConfig(stored);

    return repoPath === undefined ? config : resolveRepoConfig(config, repoPath);
  };
  const before = settings();

  for (const [key, value] of Object.entries(fields)) {
    setIn(stored, [...owner, key], value);
  }

  const after = settings();
  let stale: readonly ClearableKey[] = [];

  if (after.runner !== before.runner) {
    stale = CLEARABLE_KEYS;
  } else if ((after.agent ?? null) !== (before.agent ?? null)) {
    stale = ["model", "effort"];
  }

  for (const key of stale) {
    if (fields[key] === undefined) {
      setIn(stored, [...owner, key], undefined);
    }
  }
}

function setIn(record: Stored, [key, ...rest]: string[], value: unknown): void {
  if (key === undefined) {
    return;
  }

  if (rest.length === 0) {
    if (value === undefined) {
      delete record[key];
    } else {
      record[key] = value;
    }

    return;
  }

  const child = isRecord(record[key]) ? record[key] : {};

  record[key] = child;
  setIn(child, rest, value);

  if (Object.keys(child).length === 0) {
    delete record[key];
  }
}

async function update(path: string, change: (stored: Stored) => void): Promise<Config> {
  const stored: Stored = {
    $schema: `./${SCHEMA_FILE}`,
    ...dropRetiredSettings(await readStored(path)),
  };

  change(stored);
  await writeFile(path, `${JSON.stringify(stored, null, 2)}\n`);
  await ensureConfigSchema(join(dirname(path), SCHEMA_FILE));

  return resolveConfig(stored);
}

async function readStored(path: string): Promise<Stored> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as Stored;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return {};
    }

    throw error;
  }
}
