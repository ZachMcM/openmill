import { AGENTS, RUNNERS, runnerDescriptor, type AgentName, type RunnerName } from "./runners.ts";
import type { Config, RepoConfig } from "./config.ts";
export const LOCAL_SERVER = "local";
export const PUSH_MODES = ["wait", "auto"] as const;
export const CONFIG_KEYS = [
  "workerName",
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
  "base",
  "worktree_setup",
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
export const REPO_ONLY_KEYS = ["base", "worktree_setup"] as const;

export type RepoOnlyKey = (typeof REPO_ONLY_KEYS)[number];

const SERVER_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]*$/;

export type ParsedValue<T> = { ok: true; value: T } | { ok: false; error: string };

export function validateServerName(name: string): ParsedValue<string> {
  const trimmed = name.trim();

  if (trimmed === "") {
    return { ok: false, error: "server name must not be empty" };
  }

  if (trimmed === LOCAL_SERVER) {
    return { ok: false, error: `server name cannot be "${LOCAL_SERVER}"` };
  }

  if (!SERVER_NAME_PATTERN.test(trimmed)) {
    return {
      ok: false,
      error: `invalid server name ${JSON.stringify(name)}: use lowercase letters, digits, "-", or "_" starting with a letter or digit`,
    };
  }

  return { ok: true, value: trimmed };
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

  if (key === "activeServer" || key === "servers") {
    return `${key} isn't a config key; use openmill server`;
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

export function parseRunnerValue(
  runner: RunnerName,
  key: ClearableKey,
  value: string | null,
): ParsedValue<string | null> {
  const { agents, label } = runnerDescriptor(runner);

  if (key === "agent") {
    if (!agents) return { ok: false, error: `${label} doesn't accept an agent` };

    return value === null ? { ok: true, value } : parseOneOf(key, agents)(value.trim());
  }

  return value === null ? { ok: true, value } : parseNonEmpty(key)(value);
}

export function parseConfigValue(
  key: ConfigKey,
  value: string | null,
): ParsedValue<Config[ConfigKey]> {
  if (value === null) {
    return { ok: false, error: key + " can't be null" };
  }

  switch (key) {
    case "workerName":
      return parseNonEmpty("workerName")(value);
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
    return { ok: false, error: key + " can't be null" };
  }

  switch (key) {
    case "base":
    case "worktree_setup":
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
