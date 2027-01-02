import { homedir } from "node:os";
import { basename, resolve } from "node:path";
import * as p from "@clack/prompts";
import {
  AGENT_LABELS,
  isAgent,
  runnerDescriptor,
  type RunnerName,
  type ClearableKey,
  isClearableKey,
  parseModel,
  parseEffort,
  RUNNER_LABELS,
  RUNNERS,
  isRepoConfigKey,
  parseConfigValue,
  parseRepoConfigValue,
  resolvePaths,
  resolveRepoConfig,
  type Config,
  type ConfigKey,
  type RepoConfig,
  type RepoConfigKey,
  type ResolvedRepoConfig,
} from "@openmill/core";
import { readConfig } from "@openmill/worker/config";
import { run } from "./system.ts";
import { answer } from "./ui.ts";

export interface LocalConfigSnapshot {
  runner: RunnerName;
  config: Config;
  repo?: {
    path: string;
    overrides: RepoConfig;
    resolved: ResolvedRepoConfig;
  };
}

export interface SelectOption<T extends string = string> {
  value: T;
  label?: string;
  hint?: string;
}

export interface ResetOption {
  label: string;
  hint?: string;
}

export type Scope = { scope: "global" } | { scope: "repo"; repo: string };

export const RUNNER_OPTIONS = RUNNERS.map((value) => ({ value, label: RUNNER_LABELS[value] }));
export function agentOptions(runner: RunnerName) {
  return (runnerDescriptor(runner).agents ?? []).map((value) => ({
    value,
    label: isAgent(value) ? AGENT_LABELS[value] : value,
  }));
}

// Clears an inherited value, the same as typing "default" on the command line.
export const CLEAR = "default";

const RESET = "";

export function configValidator(
  key: ConfigKey | RepoConfigKey | Exclude<ClearableKey, "agent">,
  { allowBlank = false }: { allowBlank?: boolean } = {},
) {
  return (input = "") => {
    if (allowBlank && input.trim() === "") {
      return undefined;
    }

    const parsed = isClearableKey(key)
      ? (key === "model" ? parseModel : parseEffort)(input)
      : isRepoConfigKey(key)
        ? parseRepoConfigValue(key, input)
        : parseConfigValue(key, input);

    return parsed.ok ? undefined : parsed.error;
  };
}

export async function selectValue<T extends string>(
  message: string,
  options: SelectOption<T>[],
  initialValue: string | undefined,
  reset?: ResetOption,
): Promise<T | undefined> {
  const value = answer(
    await p.select<string>({
      message,
      options: reset ? [{ ...reset, value: RESET }, ...options] : options,
      initialValue: initialValue ?? RESET,
    }),
  );

  return value === RESET ? undefined : (value as T);
}

function tildify(path: string): string {
  const home = homedir();

  return path.startsWith(home) ? `~${path.slice(home.length)}` : path;
}

export function scopeRepo(scope: Scope): string | undefined {
  return scope.scope === "repo" ? scope.repo : undefined;
}

export async function pickScope(repoFlag?: string, message = "Which config?"): Promise<Scope> {
  if (repoFlag !== undefined) {
    return { scope: "repo", repo: resolve(repoFlag) };
  }

  const git = await run("git", ["rev-parse", "--show-toplevel"]);

  if (!git.ok) {
    return { scope: "global" };
  }

  const repo = git.stdout.trim();

  return answer(
    await p.select<Scope>({
      message,
      options: [
        { value: { scope: "global" }, label: `Global (${tildify(resolvePaths().config)})` },
        { value: { scope: "repo", repo }, label: `This repo (${basename(repo)})`, hint: repo },
      ],
    }),
  );
}

export interface RepoOption {
  runner?: RunnerName;
  repo?: string;
}

export function repoPath({ repo }: RepoOption): string | undefined {
  return repo === undefined ? undefined : resolve(repo);
}

export async function resolveGitRoot(dir: string): Promise<string> {
  const result = await run("git", ["-C", resolve(dir), "rev-parse", "--show-toplevel"]);

  if (!result.ok) {
    throw new Error(`${dir} is not inside a git repository`);
  }

  return resolve(result.stdout.trim());
}

export function configSnapshot(
  config: Config,
  path?: string,
  runner?: RunnerName,
): LocalConfigSnapshot {
  if (path === undefined) {
    return { config, runner: runner ?? config.runner };
  }

  return {
    config,
    runner: runner ?? config.repos?.[path]?.runner ?? config.runner,
    repo: {
      path,
      overrides: config.repos?.[path] ?? {},
      resolved: resolveRepoConfig(config, path),
    },
  };
}

export async function readConfigSnapshot(
  repo?: string,
  runner?: RunnerName,
): Promise<LocalConfigSnapshot> {
  const [config, path] = await Promise.all([
    readConfig(resolvePaths().config),
    repo === undefined ? undefined : resolveGitRoot(repo),
  ]);

  return configSnapshot(config, path, runner);
}
