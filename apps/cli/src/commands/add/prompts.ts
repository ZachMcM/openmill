import * as p from "@clack/prompts";
import { validateJobId, type IdSource, type JobSummary } from "@openmill/core";
import type { Client } from "@openmill/server/client";
import pc from "picocolors";
import {
  configValidator,
  promptEffort,
  promptModel,
  promptProvider,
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
  provider?: string;
  model?: string;
  effort?: string;
  force: boolean;
}

type TargetKind = "target" | "prompt" | "session";

const JOB_DEFAULT = { label: "Default", hint: "use the configured value" };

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

async function promptOverrides(stacked: boolean): Promise<Partial<AddOptions>> {
  const override = answer(
    await p.confirm({
      message: "Override base branch, provider, model, or effort?",
      initialValue: false,
    }),
  );

  if (!override) {
    return {};
  }

  const base = stacked ? undefined : await promptBase();
  const provider = await promptProvider(undefined, { reset: JOB_DEFAULT });
  const model = await promptModel(undefined, provider, { blank: "uses the configured model" });
  const effort = await promptEffort(undefined, { reset: JOB_DEFAULT });

  return { base, provider, model, effort };
}

export async function promptAdd(
  client: Client,
  options: AddOptions,
  jobs: JobSummary[],
): Promise<{ resolved: ResolvedTargetInput; options: AddOptions }> {
  const kind = answer(
    await p.select<TargetKind>({
      message: "What do you want to queue?",
      options: [
        {
          value: "target",
          label: "URL or file",
          hint: "Linear, Jira, Notion URL, or local file path",
        },
        { value: "prompt", label: "Inline prompt", hint: "short task description" },
        {
          value: "session",
          label: "Interactive session",
          hint: "worktree + T3 Code thread, no autonomous PR loop",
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
    ...(hasOverride ? {} : await promptOverrides(deps.length > 0)),
    id,
    deps,
    prompt,
    interactive,
  };

  return {
    resolved: { ...resolveTargetInput(target, merged, process.cwd()), idSource },
    options: merged,
  };
}
