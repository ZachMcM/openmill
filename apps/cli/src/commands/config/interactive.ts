import { isDeepStrictEqual } from "node:util";
import * as p from "@clack/prompts";
import {
  CONFIG_KEYS,
  DEFAULT_CONFIG,
  PUSH_MODES,
  REPO_CONFIG_KEYS,
  isConfigKey,
  isRepoConfigKey,
  type ConfigKey,
  type PushMode,
  type RepoConfigKey,
} from "@openmill/core";
import type { Client } from "@openmill/server/client";
import pc from "picocolors";
import {
  configValidator,
  MODEL_REQUIRED,
  pickScope,
  promptEffort,
  promptModel,
  promptProvider,
  scopeRepo,
  selectValue,
  type Scope,
} from "../../lib/config-prompts.ts";
import { connect } from "../../lib/connect.ts";
import { answer } from "../../lib/ui.ts";

type Key = ConfigKey | RepoConfigKey;
type Snapshot = Awaited<ReturnType<typeof fetchConfig>>;

interface KeyState {
  value: unknown;
  explicit: unknown;
  inherited: unknown;
  overridden: boolean;
}

const DONE = "done";

const DESCRIPTIONS: Record<Key, string> = {
  base: "base branch for jobs with no dependency",
  concurrency: "maximum jobs running at once",
  provider: "T3 Code provider for new jobs",
  model: "model for new jobs",
  effort: "reasoning effort for new jobs",
  notify_desktop: "native desktop notifications",
  trusted_bots: "bot logins whose reviews trigger follow-ups",
  review_push: "push mode for review follow-ups",
  ci_push: "push mode for CI follow-ups",
  followup_attempts: "follow-up runs before needs_input",
};

const PUSH_MODE_HINTS: Record<PushMode, string> = {
  wait: "commit the fix and wait for openmill requeue",
  auto: "push once checks and verify pass",
};

export function display(value: unknown, fallback: string): string {
  return value === undefined ? pc.dim(fallback) : String(value);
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

function keyState({ config, repo }: Snapshot, key: Key): KeyState {
  const global = key === "base" ? undefined : config[key];

  if (repo && isRepoConfigKey(key)) {
    return {
      value: repo.resolved[key],
      explicit: repo.overrides[key],
      inherited: global,
      overridden: key in repo.overrides,
    };
  }

  const fallback = key === "base" ? undefined : DEFAULT_CONFIG[key];

  return {
    value: global,
    explicit: global,
    inherited: fallback,
    overridden: global !== undefined && !isDeepStrictEqual(global, fallback),
  };
}

function currentValue(snapshot: Snapshot, key: Key): string {
  return formatValue(
    keyState(snapshot, key).value,
    snapshot.repo ? "(default)" : "(T3 Code default)",
  );
}

function keyOption(snapshot: Snapshot, key: Key, width: number) {
  const { overridden } = keyState(snapshot, key);
  let hint = DESCRIPTIONS[key];

  if (snapshot.repo) {
    hint = overridden ? "repo override" : "inherited from global";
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
      initialValue: current === undefined ? "" : String(current),
      validate: configValidator(key, { allowBlank: blank !== undefined }),
    }),
  ).trim();

  return value === "" ? undefined : value;
}

async function promptValue(snapshot: Snapshot, key: Key): Promise<string | undefined> {
  const { value, explicit, inherited, overridden } = keyState(snapshot, key);
  const inRepo = snapshot.repo !== undefined;
  const globalLabel = formatValue(inherited, "project default");
  const reset = inRepo && overridden ? { label: `Reset to global (${globalLabel})` } : undefined;

  switch (key) {
    case "provider":
      return promptProvider(
        text(explicit),
        inRepo ? { reset: { label: `Inherit global (${globalLabel})` } } : {},
      );
    case "model":
      return promptModel(text(explicit), {
        required: keyState(snapshot, "provider").value !== undefined && inherited === undefined,
        ...(inRepo ? { blank: `inherits global (${globalLabel})` } : {}),
      });
    case "effort":
      return promptEffort(text(value), { reset });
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

async function saveKey(
  client: Client,
  scope: Scope,
  key: Key,
  value: string | undefined,
): Promise<Snapshot> {
  const repo = scopeRepo(scope);

  if (value === undefined) {
    await client.config.unset(key, repo);
  } else {
    await client.config.set(key, value, repo);
  }

  const snapshot = await fetchConfig(client, scope);

  p.log.success(`${key}: ${currentValue(snapshot, key)}`);

  if (hasProviderWithoutModel(snapshot)) {
    p.log.warn(`${MODEL_REQUIRED} Jobs use the T3 Code project default until you set one.`);
  }

  return snapshot;
}

function hasProviderWithoutModel(snapshot: Snapshot): boolean {
  return (
    keyState(snapshot, "provider").value !== undefined &&
    keyState(snapshot, "model").value === undefined
  );
}

async function saveEdit(
  client: Client,
  scope: Scope,
  snapshot: Snapshot,
  key: Key,
): Promise<Snapshot> {
  const value = await promptValue(snapshot, key);

  if (
    key === "provider" &&
    value !== undefined &&
    keyState(snapshot, "model").value === undefined
  ) {
    p.log.info(MODEL_REQUIRED);
    await saveKey(client, scope, "model", await promptModel(undefined, { required: true }));
  }

  return saveKey(client, scope, key, value);
}

function scopedKey(scope: Scope, key: string): Key {
  if (keysFor(scope).includes(key as Key)) {
    return key as Key;
  }

  throw new Error(
    scope.scope === "repo" && isConfigKey(key)
      ? `${key} can't be set per repo`
      : `unknown config key ${key}`,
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
    p.outro(scope.scope === "repo" ? "This repo has no overrides" : "Every key uses its default");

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
