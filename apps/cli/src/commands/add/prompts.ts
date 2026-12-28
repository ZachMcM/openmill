import { resolve } from "node:path";
import * as p from "@clack/prompts";
import {
  AGENT_LABELS,
  EFFORTS,
  RUNNER_LABELS,
  modelDefaults,
  parseEffort,
  parseProvider,
  validateJobId,
  type AgentName,
  type IdSource,
  type JobSummary,
  type ResolvedRepoConfig,
  type RunnerName,
} from "@openmill/core";
import type { Client } from "@openmill/server/client";
import pc from "picocolors";
import {
  AGENT_OPTIONS,
  configValidator,
  selectValue,
  type ResetOption,
  type SelectOption,
} from "../../lib/config-prompts.ts";
import { resolveTargetInput, type ResolvedTargetInput } from "../../lib/target.ts";
import { answer, state } from "../../lib/ui.ts";

export interface AddOptions {
  id?: string;
  deps: string[];
  prompt?: string;
  interactive: boolean;
  repo?: string;
  base?: string;
  runner?: RunnerName;
  provider?: string;
  model?: string;
  effort?: string;
  force: boolean;
}

type TargetKind = "target" | "prompt" | "session";

const OTHER = "other";

const T3_DEFAULT: ResetOption = {
  label: "T3 Code default",
  hint: "use the T3 Code project default",
};

const MODEL_DEFAULT: ResetOption = {
  label: "Model default",
  hint: "use the model's default effort",
};

const PROVIDERS: SelectOption[] = [
  { value: "claudeAgent", label: "Claude" },
  { value: "codex", label: "Codex" },
  { value: "antigravity", label: "Antigravity" },
  { value: OTHER, label: "Other", hint: "type a provider instance id" },
];

const EFFORT_OPTIONS: SelectOption[] = [
  ...EFFORTS.map((value) => ({ value })),
  { value: OTHER, label: "Other", hint: "type a provider-specific effort" },
];

const MODEL_REQUIRED =
  "t3 thread start only passes the provider and effort along with a model, so a provider needs a model.";

function targetError(value: string): string | undefined {
  try {
    resolveTargetInput(value, { id: "placeholder" }, process.cwd());

    return undefined;
  } catch (error) {
    return (error as Error).message;
  }
}

async function promptTarget(optional: boolean): Promise<string | undefined> {
  const value = answer(
    await p.text({
      message: optional ? "URL or file path (optional)" : "URL or file path",
      placeholder: optional ? "blank starts a session with no target" : undefined,
      validate: (input = "") => (optional && input.trim() === "" ? undefined : targetError(input)),
    }),
  ).trim();

  return value === "" ? undefined : value;
}

async function promptId(initialValue = ""): Promise<string> {
  return answer(
    await p.text({
      message: "Job ID",
      initialValue,
      validate: (input = "") => {
        const valid = validateJobId(input.trim());

        return valid.ok ? undefined : valid.error;
      },
    }),
  ).trim();
}

async function promptDeps(jobs: JobSummary[], id: string): Promise<string[]> {
  const candidates = jobs.filter((job) => job.id !== id);

  if (candidates.length === 0) {
    return [];
  }

  return answer(
    await p.multiselect({
      message: "Stack on top of existing jobs? (optional)",
      options: candidates.map((job) => ({
        value: job.id,
        label: `${pc.bold(job.id)}  ${state(job.state)}`,
        hint: job.prUrl ?? job.reason ?? undefined,
      })),
      required: false,
    }),
  );
}

async function promptBase(): Promise<string | undefined> {
  const base = answer(
    await p.text({
      message: "Base branch",
      placeholder: "blank uses the repo's default branch",
      validate: configValidator("base", { allowBlank: true }),
    }),
  ).trim();

  return base === "" ? undefined : base;
}

function promptRexAgent(fallback?: AgentName): Promise<string | undefined> {
  return selectValue(
    "Agent",
    AGENT_OPTIONS,
    undefined,
    fallback === undefined ? undefined : { label: `Default (${AGENT_LABELS[fallback]})` },
  );
}

async function promptT3Provider(): Promise<string | undefined> {
  const provider = await selectValue("T3 Code provider", PROVIDERS, undefined, T3_DEFAULT);

  if (provider !== OTHER) {
    return provider;
  }

  return answer(
    await p.text({
      message: "Provider instance id",
      validate: (input = "") => {
        const parsed = parseProvider(input);

        return parsed.ok ? undefined : parsed.error;
      },
    }),
  ).trim();
}

async function promptModel(blank: string, required = false): Promise<string | undefined> {
  const model = answer(
    await p.text({
      message: "Model",
      placeholder: required ? "required with a provider" : `blank uses ${blank}`,
      validate: (input = "") => (required && input.trim() === "" ? MODEL_REQUIRED : undefined),
    }),
  ).trim();

  return model === "" ? undefined : model;
}

async function promptEffort(fallback?: string): Promise<string | undefined> {
  const effort = await selectValue(
    "Effort",
    EFFORT_OPTIONS,
    undefined,
    fallback === undefined ? MODEL_DEFAULT : { label: `Default (${fallback})` },
  );

  if (effort !== OTHER) {
    return effort;
  }

  return answer(
    await p.text({
      message: "Effort",
      validate: (input = "") => {
        const parsed = parseEffort(input);

        return parsed.ok ? undefined : parsed.error;
      },
    }),
  ).trim();
}

async function promptRunnerOverrides(
  runner: RunnerName,
  config: ResolvedRepoConfig,
): Promise<Partial<AddOptions>> {
  if (runner === "rex") {
    const provider = await promptRexAgent(config.agent);
    const defaults = modelDefaults(config, runner, provider);

    return {
      provider,
      model: await promptModel(defaults.model ?? "the agent's default"),
      effort: await promptEffort(defaults.effort),
    };
  }

  const defaults = modelDefaults(config, runner);
  const provider = await promptT3Provider();
  const model = await promptModel(
    defaults.model ?? "the T3 Code project default",
    provider !== undefined && defaults.model === undefined,
  );
  const effort =
    provider !== undefined && (model ?? defaults.model) !== undefined
      ? await promptEffort(defaults.effort)
      : undefined;

  return { provider, model, effort };
}

async function promptOverrides(
  runner: RunnerName,
  config: ResolvedRepoConfig,
  stacked: boolean,
): Promise<Partial<AddOptions>> {
  const override = answer(
    await p.confirm({
      message: `Override base branch, ${runner === "rex" ? "agent" : "provider"}, model, or effort?`,
      initialValue: false,
    }),
  );

  if (!override) {
    return {};
  }

  const base = stacked ? undefined : await promptBase();

  return { base, ...(await promptRunnerOverrides(runner, config)) };
}

export async function promptAdd(
  client: Client,
  options: AddOptions,
  jobs: JobSummary[],
): Promise<{ resolved: ResolvedTargetInput; options: AddOptions }> {
  const { config: global, repo } = await client.config.get(resolve(options.repo ?? process.cwd()));
  const config = repo?.resolved ?? global;
  const runner = options.runner ?? config.runner;
  const kind = answer(
    await p.select<TargetKind>({
      message: "What do you want to queue?",
      options: [
        {
          value: "target",
          label: "URL or file",
          hint: "GitHub issue, Linear, Jira, Notion URL, or local file path",
        },
        { value: "prompt", label: "Inline prompt", hint: "short task description" },
        {
          value: "session",
          label: "Interactive session",
          hint: `worktree + ${RUNNER_LABELS[runner]} thread, no autonomous PR loop`,
        },
      ],
    }),
  );
  let target: string | undefined;
  let prompt: string | undefined;

  if (kind === "prompt") {
    prompt = answer(
      await p.text({
        message: "Prompt",
        validate: (input = "") => (input.trim() === "" ? "prompt must not be empty" : undefined),
      }),
    ).trim();
  } else {
    target = await promptTarget(kind === "session");
  }

  const interactive = kind === "session";
  let suggested: string | undefined;

  if (options.id === undefined) {
    const resolved = resolveTargetInput(target, { prompt, interactive }, process.cwd());
    const suggestion = await client.jobs.suggestId({
      repo: options.repo ?? process.cwd(),
      target: resolved.target,
    });

    suggested = suggestion.id;
  }

  const id = options.id ?? (await promptId(suggested));
  const idSource: IdSource = id === suggested ? "derived" : "explicit";
  const deps = options.deps.length > 0 ? options.deps : await promptDeps(jobs, id);
  const hasOverride = [options.base, options.provider, options.model, options.effort].some(
    (value) => value !== undefined,
  );
  const merged: AddOptions = {
    ...options,
    ...(hasOverride ? {} : await promptOverrides(runner, config, deps.length > 0)),
    id,
    deps,
    prompt,
    interactive,
  };

  if (runner === "rex" && !merged.provider && !config.agent) {
    merged.provider = await promptRexAgent();
  }

  return {
    resolved: { ...resolveTargetInput(target, merged, process.cwd()), idSource },
    options: merged,
  };
}
