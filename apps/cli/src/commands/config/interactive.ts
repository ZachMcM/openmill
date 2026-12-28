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
  resolveExecution,
  unknownConfigKey,
  type ClearableKey,
  type ConfigKey,
  type PushMode,
  type RepoConfigKey,
} from "@openmill/core";
import type { Client } from "@openmill/server/client";
import pc from "picocolors";
import {
  CLEAR,
  RUNNER_OPTIONS,
  T3_DEFAULT,
  configValidator,
  pickScope,
  promptAgent,
  scopeRepo,
  selectValue,
  type Scope,
} from "../../lib/config-prompts.ts";
import { connect } from "../../lib/connect.ts";
import { reportRemoved, warnConfiguredSettings } from "../../lib/settings.ts";
import { clearableValue } from "../../lib/target.ts";
import { answer } from "../../lib/ui.ts";

type Key = ConfigKey | RepoConfigKey;
type Snapshot = Awaited<ReturnType<typeof fetchConfig>>;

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

function fetchConfig(client: Client, scope: Scope) {
  return client.config.get(scopeRepo(scope));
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
    case "runner":
      return selectValue(DESCRIPTIONS[key], RUNNER_OPTIONS, text(value), reset);
    case "agent": {
      const { runner } = snapshot.repo?.resolved ?? snapshot.config;
      const clear =
        runner === "t3" ? T3_DEFAULT : { label: "None", hint: "pass --agent for each job" };

      return promptAgent(
        runner,
        DESCRIPTIONS[key],
        inRepo
          ? { current: explicit === null ? CLEAR : text(value), clear, reset }
          : { current: text(value), reset: clear },
      );
    }
    case "model":
    case "effort":
      return promptText(key, explicit, {
        blank: inRepo
          ? `inherits global (${globalLabel}), "${CLEAR}" clears it`
          : "uses the runner's or agent's default",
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

// Leaving out the value unsets the key.
export async function saveValue(
  client: Client,
  key: string,
  value: string | undefined,
  repo: string | undefined,
): Promise<Snapshot> {
  const before = await client.config.get(repo);

  if (value === undefined) {
    await client.config.unset(key, repo);
  } else {
    await client.config.set(key, isClearableKey(key) ? clearableValue(value) : value, repo);
  }

  const after = await client.config.get(repo);

  if (key === "runner" || isClearableKey(key)) {
    reportRemoved(before, after, key);
    await warnConfiguredSettings(after);
  }

  return after;
}

async function saveKey(
  client: Client,
  scope: Scope,
  key: Key,
  value: string | undefined,
): Promise<Snapshot> {
  const snapshot = await saveValue(client, key, value, scopeRepo(scope));

  p.log.success(`${key}: ${currentValue(snapshot, key)}`);

  return snapshot;
}

async function saveEdit(
  client: Client,
  scope: Scope,
  snapshot: Snapshot,
  key: Key,
): Promise<Snapshot> {
  return saveKey(client, scope, key, await promptValue(snapshot, key));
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

export async function editKeys(client: Client, scope: Scope): Promise<void> {
  let snapshot = await fetchConfig(client, scope);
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

    snapshot = await saveEdit(client, scope, snapshot, key);
    last = key;
  }

  p.outro("Saved");
}

export async function editKey(client: Client, scope: Scope, key: string): Promise<void> {
  const configKey = scopedKey(scope, key);
  const snapshot = await fetchConfig(client, scope);

  await saveEdit(client, scope, snapshot, configKey);
  p.outro("Saved");
}

export async function unsetKey(client: Client, scope: Scope): Promise<void> {
  const snapshot = await fetchConfig(client, scope);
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

  await saveKey(client, scope, key, undefined);
  p.outro("Saved");
}

export async function interactive(
  repo: string | undefined,
  edit: (client: Client, scope: Scope) => Promise<void>,
): Promise<void> {
  const client = await connect();

  p.intro(pc.inverse(" openmill config "));
  await edit(client, await pickScope(repo));
}
