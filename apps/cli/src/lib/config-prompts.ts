import { homedir } from "node:os";
import { basename, resolve } from "node:path";
import * as p from "@clack/prompts";
import {
  AGENT_LABELS,
  AGENTS,
  RUNNER_LABELS,
  RUNNERS,
  isAgent,
  isRepoConfigKey,
  parseConfigValue,
  parseRepoConfigValue,
  resolvePaths,
  type ConfigKey,
  type RepoConfigKey,
} from "@openmill/core";
import { run } from "./system.ts";
import { answer } from "./ui.ts";

export interface SelectOption {
  value: string;
  label?: string;
  hint?: string;
}

export interface ResetOption {
  label: string;
  hint?: string;
}

export type Scope = { scope: "global" } | { scope: "repo"; repo: string };

export const RUNNER_OPTIONS = RUNNERS.map((value) => ({ value, label: RUNNER_LABELS[value] }));
export const AGENT_OPTIONS = AGENTS.map((value) => ({ value, label: AGENT_LABELS[value] }));

export const OTHER = "other";

const T3_AGENT_OPTIONS: SelectOption[] = [
  ...AGENT_OPTIONS.filter(({ value }) => ["claude", "codex", "agy"].includes(value)),
  { value: OTHER, label: "Other", hint: "type a T3 Code provider instance ID" },
];

const RESET = "";

export function configValidator(
  key: ConfigKey | RepoConfigKey,
  { allowBlank = false }: { allowBlank?: boolean } = {},
) {
  return (input = "") => {
    if (allowBlank && input.trim() === "") {
      return undefined;
    }

    const parsed = isRepoConfigKey(key)
      ? parseRepoConfigValue(key, input)
      : parseConfigValue(key, input);

    return parsed.ok ? undefined : parsed.error;
  };
}

export async function selectValue(
  message: string,
  options: SelectOption[],
  initialValue: string | undefined,
  reset?: ResetOption,
): Promise<string | undefined> {
  const value = answer(
    await p.select({
      message,
      options: reset ? [{ value: RESET, ...reset }, ...options] : options,
      initialValue: initialValue ?? RESET,
    }),
  );

  return value === RESET ? undefined : value;
}

export function agentLabel(agent: string): string {
  return isAgent(agent) ? AGENT_LABELS[agent] : agent;
}

export async function promptT3Agent(
  message: string,
  current: string | undefined,
  reset: ResetOption | undefined,
): Promise<string | undefined> {
  const listed = T3_AGENT_OPTIONS.some(({ value }) => value === current);
  const initial = current === undefined || listed ? current : OTHER;
  const agent = await selectValue(message, T3_AGENT_OPTIONS, initial, reset);

  if (agent !== OTHER) {
    return agent;
  }

  return answer(
    await p.text({
      message: "Provider instance ID",
      initialValue: initial === OTHER ? current : "",
      validate: configValidator("agent"),
    }),
  ).trim();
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
  repo?: string;
}

export function repoPath({ repo }: RepoOption): string | undefined {
  return repo === undefined ? undefined : resolve(repo);
}
