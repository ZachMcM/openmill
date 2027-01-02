import {
  CLEARABLE_KEYS,
  isRecord,
  parseRunnerValue,
  resolveConfig,
  type RunnerName,
  type RunnerConfig,
} from "@openmill/core";

type Stored = Record<string, unknown>;

export function setRunnerFields(
  stored: Stored,
  runner: RunnerName,
  fields: RunnerConfig,
  repoPath?: string,
): void {
  const owner = repoPath === undefined ? [] : ["repos", repoPath];
  const path = [...owner, "runners", runner];

  for (const key of CLEARABLE_KEYS) {
    if (!(key in fields)) continue;

    let value = fields[key];

    if (value !== undefined) {
      const parsed = parseRunnerValue(runner, key, value);

      if (!parsed.ok) throw new Error(parsed.error);

      value = parsed.value;
    }

    if (key === "agent") {
      const config = resolveConfig(stored);
      const global = config.runners[runner]?.agent ?? null;
      const local =
        repoPath === undefined ? undefined : config.repos?.[repoPath]?.runners?.[runner]?.agent;
      const before = local === undefined ? global : local;
      const fallback = repoPath === undefined ? null : global;

      if (before !== (value === undefined ? fallback : value)) {
        if (!("model" in fields)) setIn(stored, [...path, "model"], undefined);

        if (!("effort" in fields)) setIn(stored, [...path, "effort"], undefined);
      }
    }

    setIn(stored, [...path, key], value);
  }
}

export function setIn(record: Stored, [key, ...rest]: string[], value: unknown): void {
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
