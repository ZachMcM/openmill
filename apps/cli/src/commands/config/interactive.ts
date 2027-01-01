import { isDeepStrictEqual } from "node:util";
import * as p from "@clack/prompts";
import {
  CONFIG_KEYS,
  DEFAULT_CONFIG,
  PUSH_MODES,
  REPO_CONFIG_KEYS,
  isClearableKey,
  isConfigKey,
  isRepoConfigKey,
  isRepoOnlyKey,
  parseConfigValue,
  parseRepoConfigValue,
  resolveExecution,
  resolvePaths,
  unknownConfigKey,
  type ClearableKey,
  type ConfigKey,
  type ParsedValue,
  type PushMode,
  type RepoConfigKey,
} from "@openmill/core";
import { unsetConfigValue, writeConfigValue, writeRepoConfigValue } from "@openmill/server/config";
import pc from "picocolors";
import {
  AGENT_OPTIONS,
  CLEAR,
  RUNNER_OPTIONS,
  configSnapshot,
  configValidator,
  pickScope,
  readConfigSnapshot,
  scopeRepo,
  selectValue,
  type LocalConfigSnapshot,
  type Scope,
} from "../../lib/config-prompts.ts";
import { reportRemoved, warnConfiguredSettings } from "../../lib/settings.ts";
import { clearableValue } from "../../lib/target.ts";
import { answer } from "../../lib/ui.ts";

type Key = ConfigKey | RepoConfigKey;
type Snapshot = LocalConfigSnapshot;

interface KeyState {
  value: unknown;
  explicit: unknown;
  inherited: unknown;
  overridden: boolean;
  from: string;
}

const DONE = "done";

export const NOT_SET = "(not set)";

const DESCRIPTIONS: Record<Key, string> = {
  base: "base branch for jobs with no dependency",
  rex_worktree_setup: "shell command that sets up each new Rex worktree",
  workerName: "friendly name shown for this machine",
  runner: "where new jobs run",
  agent: "default agent for new jobs",
  model: "default model for new jobs",
  effort: "default effort for new jobs",
  concurrency: "maximum jobs running at once",
  notify_desktop: "native desktop notifications",
  trusted_bots: "bot logins whose reviews trigger follow-ups",
  review_push: "push mode for review follow-ups",
  ci_push: "push mode for CI follow-ups",
  followup_attempts: "follow-up runs before needs_input",
};

const PUSH_MODE_HINTS: Record<PushMode, string> = {
  wait: "commit the fix and wait for you to push",
  auto: "push once checks and verify pass",
};

export function display(value: unknown, fallback: string): string {
  return value === undefined || value === null ? pc.dim(fallback) : String(value);
}

function formatValue(value: unknown, fallback: string): string {
  if (Array.isArray(value)) {
    return value.length > 0 ? value.join(", ") : pc.dim("(none)");
  }

  return display(value, fallback);
}

function text(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function keysFor(scope: Scope): readonly Key[] {
  return scope.scope === "repo" ? REPO_CONFIG_KEYS : CONFIG_KEYS;
}

function fetchConfig(scope: Scope): Promise<Snapshot> {
  return readConfigSnapshot(scopeRepo(scope));
}

// What a repo gets for a setting it doesn't set. Its own runner or agent can clear the global value.
function inheritedSetting({ config, repo }: Snapshot, key: ClearableKey): string | null {
  const { [key]: _, ...others } = repo?.overrides ?? {};

  return resolveExecution(config, others)[key];
}

export function keyState(snapshot: Snapshot, key: Key): KeyState {
  const { config, repo } = snapshot;
  const global = isRepoOnlyKey(key) ? undefined : config[key];

  if (repo && isRepoConfigKey(key)) {
    const inherited = isClearableKey(key) ? inheritedSetting(snapshot, key) : global;
    const overridden = key in repo.overrides;
    let from = isRepoOnlyKey(key) ? "" : "global";

    if (overridden) {
      from = "repo";
    } else if (global && inherited === null) {
      from = `cleared by repo ${repo.resolved.runner === config.runner ? "agent" : "runner"}`;
    }

    return {
      value: repo.resolved[key],
      explicit: repo.overrides[key],
      inherited,
      overridden,
      from,
    };
  }

  const fallback = isRepoOnlyKey(key) ? undefined : DEFAULT_CONFIG[key];

  return {
    value: global,
    explicit: global,
    inherited: fallback,
    overridden: global !== undefined && !isDeepStrictEqual(global, fallback),
    from: "global",
  };
}

function currentValue(snapshot: Snapshot, key: Key): string {
  return formatValue(keyState(snapshot, key).value, key === "base" ? "(default)" : NOT_SET);
}

function keyOption(snapshot: Snapshot, key: Key, width: number) {
  const { overridden, from } = keyState(snapshot, key);
  let hint = DESCRIPTIONS[key];

  if (overridden && snapshot.repo) {
    hint = "repo override";
  } else if (snapshot.repo && !isRepoOnlyKey(key)) {
    hint = from === "global" ? "inherited from global" : from;
  }

  return { value: key, label: `${key.padEnd(width)}  ${currentValue(snapshot, key)}`, hint };
}

function keyOptions(snapshot: Snapshot, keys: readonly Key[]) {
  const width = Math.max(...keys.map((key) => key.length));

  return keys.map((key) => keyOption(snapshot, key, width));
}

async function promptText(
  key: Key,
  current: unknown,
  { blank }: { blank?: string } = {},
): Promise<string | undefined> {
  const value = answer(
    await p.text({
      message: DESCRIPTIONS[key],
      placeholder: blank === undefined ? undefined : `blank ${blank}`,
      initialValue: current === null ? CLEAR : String(current ?? ""),
      validate: configValidator(key, { allowBlank: blank !== undefined }),
    }),
  ).trim();

  return value === "" ? undefined : value;
}

async function promptValue(snapshot: Snapshot, key: Key): Promise<string | undefined> {
  const { value, explicit, inherited, overridden } = keyState(snapshot, key);
  const inRepo = snapshot.repo !== undefined;
  const globalLabel = formatValue(inherited, "default");
  const reset = inRepo && overridden ? { label: `Reset to global (${globalLabel})` } : undefined;

  switch (key) {
    case "workerName":
      return promptText(key, explicit, { blank: "uses this machine's hostname" });
    case "runner":
      return selectValue(DESCRIPTIONS[key], RUNNER_OPTIONS, text(value), reset);
    case "agent": {
      const clear = { label: "None", hint: "pass --agent for each job" };

      return inRepo
        ? selectValue(
            DESCRIPTIONS[key],
            [{ ...clear, value: CLEAR }, ...AGENT_OPTIONS],
            explicit === null ? CLEAR : text(value),
            reset,
          )
        : selectValue(DESCRIPTIONS[key], AGENT_OPTIONS, text(value), clear);
    }
    case "model":
    case "effort":
      return promptText(key, explicit, {
        blank: inRepo
          ? `inherits global (${globalLabel}), "${CLEAR}" clears it`
          : "uses the agent's default",
      });
    case "review_push":
    case "ci_push":
      return selectValue(
        DESCRIPTIONS[key],
        PUSH_MODES.map((mode) => ({ value: mode, hint: PUSH_MODE_HINTS[mode] })),
        text(value),
        reset,
      );
    case "notify_desktop":
      return String(
        answer(
          await p.confirm({
            message: "Send desktop notifications?",
            initialValue: value !== false,
          }),
        ),
      );
    case "concurrency":
    case "followup_attempts":
      return promptText(key, explicit, inRepo ? { blank: `inherits global (${globalLabel})` } : {});
    case "base":
      return promptText(key, explicit, { blank: "uses the repo's default branch" });
    case "rex_worktree_setup":
      return promptText(key, explicit, { blank: "runs nothing" });
    case "trusted_bots":
      return answer(
        await p.text({
          message: DESCRIPTIONS[key],
          placeholder: "comma-separated GitHub logins, blank clears the list",
          initialValue: Array.isArray(value) ? value.join(", ") : "",
        }),
      ).trim();
  }
}

function parsedValue<T>(result: ParsedValue<T>): T {
  if (!result.ok) {
    throw new Error(result.error);
  }

  return result.value;
}

// Leaving out the value unsets the key.
export async function saveValue(
  key: string,
  value: string | undefined,
  repo: string | undefined,
): Promise<Snapshot> {
  const configPath = resolvePaths().config;
  const before = await readConfigSnapshot(repo);
  const raw = value === undefined ? undefined : isClearableKey(key) ? clearableValue(value) : value;
  let written;

  if (before.repo) {
    if (!isRepoConfigKey(key)) {
      throw new Error(`${key} can't be set per repo`);
    }

    written =
      raw === undefined
        ? await unsetConfigValue(configPath, key, before.repo.path)
        : await writeRepoConfigValue(
            configPath,
            before.repo.path,
            key,
            parsedValue(parseRepoConfigValue(key, raw)),
          );
  } else {
    if (!isConfigKey(key)) {
      throw new Error(unknownConfigKey(key));
    }

    written =
      raw === undefined
        ? await unsetConfigValue(configPath, key)
        : await writeConfigValue(configPath, key, parsedValue(parseConfigValue(key, raw)));
  }

  const after = configSnapshot(written, before.repo?.path);

  if (key === "runner" || isClearableKey(key)) {
    reportRemoved(before, after, key);
    await warnConfiguredSettings(after);
  }

  return after;
}

async function saveKey(scope: Scope, key: Key, value: string | undefined): Promise<Snapshot> {
  const snapshot = await saveValue(key, value, scopeRepo(scope));

  p.log.success(`${key}: ${currentValue(snapshot, key)}`);

  return snapshot;
}

async function saveEdit(scope: Scope, snapshot: Snapshot, key: Key): Promise<Snapshot> {
  return saveKey(scope, key, await promptValue(snapshot, key));
}

function scopedKey(scope: Scope, key: string): Key {
  if (keysFor(scope).includes(key as Key)) {
    return key as Key;
  }

  throw new Error(
    scope.scope === "repo" && isConfigKey(key)
      ? `${key} can't be set per repo`
      : unknownConfigKey(key),
  );
}

export async function editKeys(scope: Scope): Promise<void> {
  let snapshot = await fetchConfig(scope);
  let last: Key | undefined;

  for (;;) {
    const key = answer(
      await p.select<Key | typeof DONE>({
        message: "Which key do you want to change?",
        options: [...keyOptions(snapshot, keysFor(scope)), { value: DONE, label: "Done" }],
        initialValue: last,
      }),
    );

    if (key === DONE) {
      break;
    }

    snapshot = await saveEdit(scope, snapshot, key);
    last = key;
  }

  p.outro("Saved");
}

export async function editKey(scope: Scope, key: string): Promise<void> {
  const configKey = scopedKey(scope, key);
  const snapshot = await fetchConfig(scope);

  await saveEdit(scope, snapshot, configKey);
  p.outro("Saved");
}

export async function unsetKey(scope: Scope): Promise<void> {
  const snapshot = await fetchConfig(scope);
  const keys = keysFor(scope).filter((key) => keyState(snapshot, key).overridden);

  if (keys.length === 0) {
    p.outro(scope.scope === "repo" ? "This repo has no overrides" : "Nothing to unset");

    return;
  }

  const key = answer(
    await p.select<Key>({
      message: "Which key do you want to unset?",
      options: keyOptions(snapshot, keys),
    }),
  );

  await saveKey(scope, key, undefined);
  p.outro("Saved");
}

export async function interactive(
  repo: string | undefined,
  edit: (scope: Scope) => Promise<void>,
): Promise<void> {
  p.intro(pc.inverse(" openmill config "));
  await edit(await pickScope(repo));
}
