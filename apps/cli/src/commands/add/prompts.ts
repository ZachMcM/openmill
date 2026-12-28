import { resolve } from "node:path";
import * as p from "@clack/prompts";
import {
  EFFORTS,
  RUNNER_LABELS,
  RUNNERS,
  isUnstarted,
  parseEffort,
  resolveExecution,
  validateJobId,
  type IdSource,
  type JobSummary,
  type RunnerName,
  type ExecutionOverrides,
  type ExecutionSettings,
} from "@openmill/core";
import type { Client } from "@openmill/server/client";
import pc from "picocolors";
import {
  CLEAR,
  OTHER,
  RUNNER_OPTIONS,
  T3_DEFAULT,
  agentLabel,
  configValidator,
  promptAgent,
  selectValue,
  type ResetOption,
  type SelectOption,
} from "../../lib/config-prompts.ts";
import { settingsLabel } from "../../lib/settings.ts";
import { clearableValue, resolveTargetInput, type ResolvedTargetInput } from "../../lib/target.ts";
import { answer, state } from "../../lib/ui.ts";

export interface AddOptions extends ExecutionOverrides {
  id?: string;
  deps: string[];
  prompt?: string;
  interactive: boolean;
  repo?: string;
  base?: string;
  force: boolean;
}

type TargetKind = "target" | "prompt" | "session";

const MODEL_DEFAULT: ResetOption = {
  label: "Model default",
  hint: "use the model's default effort",
};

const EFFORT_OPTIONS: SelectOption[] = [
  ...EFFORTS.map((value) => ({ value })),
  { value: OTHER, label: "Other", hint: "type an agent-specific effort" },
];

const MODEL_REQUIRED = "T3 Code needs a model with an agent";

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

async function promptRunner(current: RunnerName): Promise<RunnerName> {
  const runner = await selectValue("Runner", RUNNER_OPTIONS, current);

  return RUNNERS.find((name) => name === runner) ?? current;
}

async function promptJobAgent({
  runner,
  agent,
}: ExecutionSettings): Promise<string | null | undefined> {
  const clear = runner === "t3" ? T3_DEFAULT : undefined;
  const picked = await promptAgent(
    runner,
    "Agent",
    agent === null
      ? { reset: clear }
      : { reset: { label: `Default (${agentLabel(agent)})` }, clear },
  );

  return picked && clearableValue(picked);
}

function needsModel({ runner, agent, model }: ExecutionSettings): boolean {
  return runner === "t3" && agent !== null && model === null;
}

function parseModelInput(input: string): string | null | undefined {
  const model = input.trim();

  return model === "" ? undefined : clearableValue(model);
}

async function promptModel(settings: ExecutionSettings): Promise<string | null | undefined> {
  const inherited = settings.model
    ? `blank uses ${settings.model}`
    : "blank uses the agent's default";
  const clear = settings.runner === "rex" && settings.model ? `, "${CLEAR}" clears it` : "";

  return parseModelInput(
    answer(
      await p.text({
        message: "Model",
        placeholder: needsModel(settings) ? MODEL_REQUIRED : `${inherited}${clear}`,
        validate: (input = "") =>
          needsModel(resolveExecution(settings, { model: parseModelInput(input) }))
            ? MODEL_REQUIRED
            : undefined,
      }),
    ),
  );
}

async function promptEffort(fallback: string | null): Promise<string | null | undefined> {
  const effort = await selectValue(
    "Effort",
    fallback === null ? EFFORT_OPTIONS : [{ ...MODEL_DEFAULT, value: CLEAR }, ...EFFORT_OPTIONS],
    undefined,
    fallback === null ? MODEL_DEFAULT : { label: `Default (${fallback})` },
  );

  if (effort !== OTHER) {
    return effort && clearableValue(effort);
  }

  const typed = answer(
    await p.text({
      message: "Effort",
      validate: (input = "") => {
        const parsed = parseEffort(input);

        return parsed.ok ? undefined : parsed.error;
      },
    }),
  ).trim();

  return clearableValue(typed);
}

// Each answer decides what the next question defaults to.
async function promptSettings(
  base: ExecutionSettings,
  askRunner: boolean,
): Promise<ExecutionOverrides> {
  const runner = askRunner ? await promptRunner(base.runner) : base.runner;
  const overrides: ExecutionOverrides = runner === base.runner ? {} : { runner };

  overrides.agent = await promptJobAgent(resolveExecution(base, overrides));

  const settings = resolveExecution(base, overrides);

  // Without an agent, T3 Code's project settings pick the model and effort.
  if (settings.agent === null) {
    return { ...overrides, model: null, effort: null };
  }

  overrides.model = await promptModel(settings);
  overrides.effort = await promptEffort(settings.effort);

  return overrides;
}

async function promptOverrides(
  settings: ExecutionSettings,
  { askRunner, stacked }: { askRunner: boolean; stacked: boolean },
): Promise<Partial<AddOptions>> {
  p.log.info(`This job uses ${settingsLabel(settings)}`);

  const keys = [...(askRunner ? ["runner"] : []), "agent", "model", "effort"];
  const override = answer(
    await p.confirm({
      message: `Change the ${keys.join(", ")}${stacked ? "" : ", or base branch"} for this job?`,
      initialValue: false,
    }),
  );

  if (!override) {
    return {};
  }

  const overrides = await promptSettings(settings, askRunner);

  return stacked ? overrides : { ...overrides, base: await promptBase() };
}

export async function promptAdd(
  client: Client,
  options: AddOptions,
  jobs: JobSummary[],
): Promise<{ resolved: ResolvedTargetInput; options: AddOptions }> {
  const { config: global, repo } = await client.config.get(resolve(options.repo ?? process.cwd()));
  const config = repo?.resolved ?? global;
  const { runner } = resolveExecution(config, { runner: options.runner });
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
  const existing = jobs.find((job) => job.id === id);
  const inherited =
    existing && isUnstarted(existing) ? await client.jobs.get(id, existing.repo) : config;
  const settings = resolveExecution(inherited, { runner: options.runner });
  const deps = options.deps.length > 0 ? options.deps : await promptDeps(jobs, id);
  const hasOverride = [options.base, options.agent, options.model, options.effort].some(
    (value) => value !== undefined,
  );
  const merged: AddOptions = {
    ...options,
    ...(hasOverride
      ? {}
      : await promptOverrides(settings, {
          askRunner: options.runner === undefined,
          stacked: deps.length > 0,
        })),
    id,
    deps,
    prompt,
    interactive,
  };

  const final = resolveExecution(inherited, merged);

  if (final.runner === "rex" && final.agent === null) {
    merged.agent = await promptJobAgent(final);
  } else if (needsModel(final)) {
    merged.model = await promptModel(final);
  }

  return {
    resolved: { ...resolveTargetInput(target, merged, process.cwd()), idSource },
    options: merged,
  };
}
