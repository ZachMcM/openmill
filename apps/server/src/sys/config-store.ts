import { readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  CONFIG_JSON_SCHEMA,
  isRecord,
  resolveConfig,
  type Config,
  type ConfigKey,
  type PromptKind,
  type RepoConfig,
  type RepoConfigKey,
} from "@openmill/core";

type Stored = Record<string, unknown>;

const SCHEMA_FILE = "config.schema.json";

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

export function writeSetupFields(
  path: string,
  fields: Pick<Partial<Config>, "setupComplete" | "runner" | "agent">,
): Promise<Config> {
  return update(path, (stored) => {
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
