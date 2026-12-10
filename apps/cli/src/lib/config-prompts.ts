import { homedir } from "node:os";
import { basename, resolve } from "node:path";
import * as p from "@clack/prompts";
import {
  DEFAULT_CONFIG,
  EFFORTS,
  isRepoConfigKey,
  parseConfigValue,
  parseRepoConfigValue,
  resolvePaths,
  type ConfigKey,
  type RepoConfigKey,
} from "@openmill/core";
import { run } from "./system.ts";
import { answer } from "./ui.ts";

interface SelectOption {
  value: string;
  label?: string;
  hint?: string;
}

interface ResetOption {
  label: string;
  hint?: string;
}

export type Scope = { scope: "global" } | { scope: "repo"; repo: string };

const RESET = "";
const OTHER_PROVIDER = "other";

const PROJECT_DEFAULT: ResetOption = {
  label: "Project default",
  hint: "whatever the T3 Code project uses",
};

export const PROVIDERS: SelectOption[] = [
  { value: "claudeAgent", label: "Claude" },
  { value: "codex", label: "Codex" },
  { value: "antigravity", label: "Antigravity" },
  { value: OTHER_PROVIDER, label: "Other", hint: "type a provider instance id" },
];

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

export async function promptProvider(
  current?: string,
  { reset = PROJECT_DEFAULT }: { reset?: ResetOption } = {},
): Promise<string | undefined> {
  const known = current === undefined || PROVIDERS.some((option) => option.value === current);
  const provider = await selectValue(
    "Which T3 Code provider should run jobs by default?",
    PROVIDERS,
    known ? current : OTHER_PROVIDER,
    reset,
  );

  if (provider !== OTHER_PROVIDER) {
    return provider;
  }

  return answer(
    await p.text({
      message: "Provider instance id",
      initialValue: known ? "" : current,
      validate: configValidator("provider"),
    }),
  ).trim();
}

export const MODEL_REQUIRED =
  "t3 thread start only passes the provider and effort along with a model, so a provider needs a model.";

export async function promptModel(
  current?: string,
  {
    required = false,
    blank = "uses the T3 Code project default",
  }: { required?: boolean; blank?: string } = {},
): Promise<string | undefined> {
  const model = answer(
    await p.text({
      message: "Default model",
      placeholder: required ? "required with a provider" : `blank ${blank}`,
      initialValue: current ?? "",
      validate: (input = "") => (required && input.trim() === "" ? MODEL_REQUIRED : undefined),
    }),
  ).trim();

  return model === "" ? undefined : model;
}

export async function promptEffort(
  current?: string,
  { reset }: { reset?: ResetOption } = {},
): Promise<string | undefined> {
  return selectValue(
    "How much effort should agents spend?",
    EFFORTS.map((value) => ({ value })),
    current !== undefined && (EFFORTS as readonly string[]).includes(current)
      ? current
      : reset
        ? undefined
        : DEFAULT_CONFIG.effort,
    reset,
  );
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
