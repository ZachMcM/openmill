import { randomUUID } from "node:crypto";
import { watch, type FSWatcher } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { basename, dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  CLEARABLE_KEYS,
  CONFIG_JSON_SCHEMA,
  LOCAL_SERVER,
  dropRetiredSettings,
  isRecord,
  resolveConfig,
  resolveRepoConfig,
  validateServerName,
  type ClearableKey,
  type Config,
  type ConfigKey,
  type PromptKind,
  type RepoConfig,
  type RepoConfigKey,
  type ServerProfile,
} from "@openmill/core";

type Stored = Record<string, unknown>;

type RunnerFields = Pick<Partial<Config>, "runner" | "agent">;
type SetupFields = Pick<Partial<Config>, "setupComplete" | "runner" | "agent">;

export interface ConfigReader {
  get(): Config;
  refresh?(): Promise<Config>;
}

export interface ConfigStore extends ConfigReader {
  refresh(): Promise<Config>;
  close(): void;
}

export interface ConfigStoreOptions {
  onChange?: () => void;
  signal?: AbortSignal;
  log?: (message: string) => void;
}

const SCHEMA_FILE = "config.schema.json";
const WATCH_DEBOUNCE_MS = 50;
const WATCH_POLL_FALLBACK_MS = 2_000;
const IPV4_PATTERN = /^\d{1,3}(?:\.\d{1,3}){3}$/;

export async function createConfigStore(
  path: string,
  { onChange = () => {}, signal, log = () => {} }: ConfigStoreOptions = {},
): Promise<ConfigStore> {
  let config = await readConfig(path);
  let closed = false;
  let timer: NodeJS.Timeout | undefined;
  let pollTimer: NodeJS.Timeout | undefined;
  let pendingReload: Promise<Config> | undefined;
  let dirty = false;
  let watcher: FSWatcher | undefined;

  function reload(): Promise<Config> {
    if (pendingReload) {
      dirty = true;

      return pendingReload;
    }

    pendingReload = (async () => {
      try {
        do {
          dirty = false;

          if (closed) {
            return config;
          }

          try {
            const next = await readConfig(path);

            if (!closed && !isDeepStrictEqual(config, next)) {
              config = next;
              onChange();
            }
          } catch (error) {
            log(`reloading ${path} failed: ${String(error)}`);
          }
        } while (dirty);
      } finally {
        pendingReload = undefined;
      }

      return config;
    })();

    return pendingReload;
  }

  const startPollFallback = () => {
    if (closed || pollTimer) {
      return;
    }

    pollTimer = setInterval(() => void reload(), WATCH_POLL_FALLBACK_MS);
    pollTimer.unref();
  };

  const file = basename(path);
  const tempPrefix = `.${file}.`;
  const scheduleReload = () => {
    if (closed) {
      return;
    }

    clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      void reload();
    }, WATCH_DEBOUNCE_MS);
  };

  try {
    watcher = watch(dirname(path), { persistent: false }, (_eventType, filename) => {
      const name = filename?.toString();

      if (name && name !== file && !name.startsWith(tempPrefix)) {
        return;
      }

      scheduleReload();
    });
    watcher.on("error", (error) => {
      log(`watching ${path} failed: ${String(error)}`);
      watcher?.close();
      watcher = undefined;
      startPollFallback();
    });
  } catch (error) {
    log(`watching ${path} failed: ${String(error)}`);
    startPollFallback();
  }

  const close = () => {
    if (closed) {
      return;
    }

    closed = true;
    clearTimeout(timer);
    timer = undefined;
    clearInterval(pollTimer);
    pollTimer = undefined;
    watcher?.close();
    watcher = undefined;
  };

  if (signal?.aborted) {
    close();
  } else {
    signal?.addEventListener("abort", close, { once: true });
  }

  return {
    get: () => config,
    refresh: () => reload(),
    close,
  };
}

export async function readConfig(path: string): Promise<Config> {
  return resolveConfig(await readStored(path));
}

export async function ensureConfigSchema(schemaPath: string): Promise<void> {
  await mkdir(dirname(schemaPath), { recursive: true, mode: 0o700 });
  await atomicWrite(schemaPath, `${JSON.stringify(CONFIG_JSON_SCHEMA, null, 2)}\n`);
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

export function unsetConfigValue(path: string, key: ConfigKey): Promise<Config>;
export function unsetConfigValue(
  path: string,
  key: RepoConfigKey,
  repoPath: string,
): Promise<Config>;
export function unsetConfigValue(
  path: string,
  key: ConfigKey | RepoConfigKey,
  repoPath?: string,
): Promise<Config> {
  return repoPath === undefined
    ? writeConfigValue(path, key as ConfigKey, undefined)
    : writeRepoConfigValue(path, repoPath, key as RepoConfigKey, undefined);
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

export function writeRunnerSettings(path: string, fields: RunnerFields): Promise<Config> {
  return update(path, (stored) => setFields(stored, fields));
}

export function writeSetupFields(path: string, fields: SetupFields): Promise<Config> {
  return update(path, (stored) => setFields(stored, fields));
}

export function writeServerProfiles(
  path: string,
  servers: Record<string, ServerProfile>,
): Promise<Config> {
  const entries: Array<[string, ServerProfile]> = [];

  for (const [name, profile] of Object.entries(servers)) {
    const valid = validateServerName(name);

    if (!valid.ok || valid.value !== name) {
      throw new Error(valid.ok ? `invalid server name ${JSON.stringify(name)}` : valid.error);
    }

    const ssh = profile.ssh.trim();

    if (ssh === "") {
      throw new Error(`server "${name}" ssh target must not be empty`);
    }

    entries.push([name, { ssh }]);
  }

  const normalized = Object.fromEntries(entries);

  return update(path, (stored) => {
    if (entries.length === 0) {
      delete stored.servers;
    } else {
      stored.servers = normalized;
    }

    if (
      typeof stored.activeServer === "string" &&
      stored.activeServer !== LOCAL_SERVER &&
      !Object.hasOwn(normalized, stored.activeServer)
    ) {
      delete stored.activeServer;
    }
  });
}

export function setActiveServer(path: string, name: string): Promise<Config> {
  return update(path, (stored) => {
    if (name === LOCAL_SERVER) {
      stored.activeServer = LOCAL_SERVER;

      return;
    }

    const valid = validateServerName(name);

    if (!valid.ok) {
      throw new Error(valid.error);
    }

    const current = resolveConfig(stored);

    if (!Object.hasOwn(current.servers, valid.value)) {
      throw new Error(`unknown server "${valid.value}"`);
    }

    stored.activeServer = valid.value;
  });
}

export async function readOrCreateWorkerId(path: string): Promise<string> {
  const existing = await readTrimmed(path);

  if (existing) {
    return existing;
  }

  await mkdir(dirname(path), { recursive: true, mode: 0o700 });

  const id = randomUUID();

  try {
    await writeFile(path, `${id}\n`, { flag: "wx", mode: 0o600 });

    return id;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      const raced = await readTrimmed(path);

      if (raced) {
        return raced;
      }

      await writeFile(path, `${id}\n`, { mode: 0o600 });

      return id;
    }

    throw error;
  }
}

export function resolveWorkerName(
  config: Pick<Config, "workerName">,
  fallbackHostname: string = hostname(),
): string {
  const configured = config.workerName?.trim();

  if (configured) {
    return configured;
  }

  const trimmed = fallbackHostname.trim().replace(/\.local$/i, "");

  if (trimmed === "") {
    return "worker";
  }

  const cleaned = IPV4_PATTERN.test(trimmed) ? trimmed : (trimmed.split(".")[0] ?? trimmed);

  return cleaned === "" ? "worker" : cleaned;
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

async function atomicWrite(path: string, content: string): Promise<void> {
  const tmp = join(dirname(path), `.${basename(path)}.${process.pid}.${randomUUID()}.tmp`);

  try {
    await writeFile(tmp, content);
    await rename(tmp, path);
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
}

async function update(path: string, change: (stored: Stored) => void): Promise<Config> {
  const stored: Stored = {
    $schema: `./${SCHEMA_FILE}`,
    ...dropRetiredSettings(await readStored(path)),
  };

  change(stored);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await atomicWrite(path, `${JSON.stringify(stored, null, 2)}\n`);
  await ensureConfigSchema(join(dirname(path), SCHEMA_FILE));

  return resolveConfig(stored);
}

async function readTrimmed(path: string): Promise<string | undefined> {
  try {
    const value = (await readFile(path, "utf8")).trim();

    return value === "" ? undefined : value;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return undefined;
    }

    throw error;
  }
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
