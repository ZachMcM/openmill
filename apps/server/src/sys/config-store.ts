import { readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  CLEARABLE_KEYS,
  CONFIG_JSON_SCHEMA,
  isRecord,
  resolveConfig,
  resolveExecution,
  resolvePrompt,
  resolveRepoConfig,
  type Config,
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
  return update(path, (stored) => setIn(stored, [key], value));
}

export function writeRepoConfigValue(
  path: string,
  repoPath: string,
  key: RepoConfigKey,
  value: RepoConfig[RepoConfigKey],
): Promise<Config> {
  return update(path, (stored) => setIn(stored, ["repos", repoPath, key], value));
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

// Settings that belong to the runner or agent being replaced are removed.
export function writeSetupFields(path: string, fields: SetupFields): Promise<Config> {
  return update(path, (stored) => {
    const current = resolveConfig(stored);
    const next = resolveExecution(current, { runner: fields.runner, agent: fields.agent });

    for (const key of CLEARABLE_KEYS) {
      if (next[key] === null && current[key]) {
        setIn(stored, [key], undefined);
      }
    }

    for (const [key, value] of Object.entries(fields)) {
      setIn(stored, [key], value);
    }
  });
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
  const stored: Stored = { $schema: `./${SCHEMA_FILE}`, ...(await readStored(path)) };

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
