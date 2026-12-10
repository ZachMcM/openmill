import { randomBytes } from "node:crypto";
import { resolve } from "node:path";
import * as p from "@clack/prompts";
import {
  FINISHED_STATES,
  fallbackIdPrefix,
  nextAvailableId,
  parseEffort,
  parseModel,
  parseProvider,
  parseTarget,
  validateJobId,
  type IdSource,
  type JobState,
  type ParsedValue,
} from "@openmill/core";
import type { Client } from "@openmill/server/client";
import { Command, InvalidArgumentError } from "commander";
import pc from "picocolors";
import { configValidator, promptEffort, promptModel, promptProvider } from "./config-prompts.ts";
import { connect } from "./connect.ts";
import { unwrap } from "./output.ts";
import { resolveTargetInput, type ResolvedTargetInput } from "./target.ts";
import { answer, Cancelled, isInteractive, spin, state } from "./ui.ts";

interface AddOptions {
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

type JobSummary = Awaited<ReturnType<typeof fetchRepoJobs>>[number];
type TargetKind = "target" | "prompt" | "session";

const JOB_DEFAULT = { label: "Default", hint: "use the configured value" };

function collectOption(value: string, previous: string[]): string[] {
  return [...previous, value];
}

function option<T>(parse: (value: string) => ParsedValue<T>) {
  return (value: string): T => {
    const parsed = parse(value);

    if (!parsed.ok) {
      throw new InvalidArgumentError(parsed.error);
    }

    return parsed.value;
  };
}

async function fetchRepoJobs(client: Client, repo: string) {
  const { jobs } = await unwrap(client.jobs.$get({ query: { repo: resolve(repo), all: "true" } }));

  return jobs;
}

function targetError(value: string): string | undefined {
  try {
    resolveTargetInput(value, { id: "placeholder" }, process.cwd());

    return undefined;
  } catch (error) {
    return (error as Error).message;
  }
}

function generateFallbackId(prefix: string, taken: ReadonlySet<string>): string {
  for (let attempt = 0; attempt < 32; attempt += 1) {
    const candidate = `${prefix}-${randomBytes(2).toString("hex")}`;

    if (!taken.has(candidate)) {
      return candidate;
    }
  }

  return nextAvailableId(prefix, taken);
}

function suggestedId(input: {
  target?: string;
  prompt?: string;
  interactive: boolean;
  takenIds: ReadonlySet<string>;
}): string | undefined {
  const parsed = parseTarget({
    target: input.target,
    prompt: input.prompt,
    interactive: input.interactive,
  });

  if (!parsed.ok) {
    return undefined;
  }

  const { id, target } = parsed.value;

  if (id === undefined) {
    return generateFallbackId(fallbackIdPrefix(target.kind), input.takenIds);
  }

  if (target.kind === "linear" || target.kind === "jira") {
    return id;
  }

  return nextAvailableId(id, input.takenIds);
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

async function promptAdd(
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

  const takenIds = new Set(jobs.map((job) => job.id));
  const activeJobs = jobs.filter((job) => !FINISHED_STATES.includes(job.state as JobState));
  const suggested =
    options.id === undefined
      ? suggestedId({ target, prompt, interactive: kind === "session", takenIds })
      : undefined;
  const id = options.id ?? (await promptId(suggested));
  const idSource: IdSource =
    options.id === undefined && suggested !== undefined && id === suggested
      ? "derived"
      : "explicit";
  const deps = options.deps.length > 0 ? options.deps : await promptDeps(activeJobs, id);
  const hasOverride = [options.base, options.provider, options.model, options.effort].some(
    (value) => value !== undefined,
  );
  const merged: AddOptions = {
    ...options,
    ...(hasOverride ? {} : await promptOverrides(deps.length > 0)),
    id,
    deps,
    prompt,
    interactive: kind === "session",
  };

  return {
    resolved: { ...resolveTargetInput(target, merged, process.cwd()), idSource },
    options: merged,
  };
}

function submit(client: Client, resolved: ResolvedTargetInput, options: AddOptions) {
  return client.jobs.$post({
    json: {
      repo: options.repo ?? process.cwd(),
      id: resolved.id,
      idSource: resolved.idSource,
      target: resolved.target,
      dependsOn: resolved.dependsOn,
      interactive: resolved.interactive,
      base: options.base,
      provider: options.provider,
      model: options.model,
      effort: options.effort,
      force: options.force,
    },
  });
}

async function queue(client: Client, resolved: ResolvedTargetInput, options: AddOptions) {
  const label = resolved.id ?? fallbackIdPrefix(resolved.target.kind);
  const res = await spin(`queuing ${label}`, () => submit(client, resolved, options));

  if (res.status !== 409 || options.force) {
    return unwrap(res);
  }

  const { error } = (await res.json()) as { error?: unknown };

  p.log.warn(typeof error === "string" ? error : `${label} already exists`);

  if (!answer(await p.confirm({ message: `Re-queue ${label}?` }))) {
    throw new Cancelled();
  }

  return spin(`re-queuing ${label}`, () =>
    unwrap(submit(client, resolved, { ...options, force: true })),
  );
}

async function addInteractively(options: AddOptions): Promise<void> {
  const client = await connect();
  const jobs = await fetchRepoJobs(client, options.repo ?? process.cwd());

  p.intro(pc.inverse(" openmill add "));

  const input = await promptAdd(options, jobs);
  const job = await queue(client, input.resolved, input.options);

  p.outro(`${job.action} ${job.id}`);
}

export function addCommand(): Command {
  return new Command("add")
    .description(
      "queue a Linear/Jira/Notion URL, local file, inline prompt, or interactive session",
    )
    .argument("[target]", "Linear, Jira, or Notion URL, or a local file path")
    .option("--id <id>", "job ID (auto-derived if omitted)")
    .option(
      "--deps <ids>",
      "dependency job IDs to stack on top of (comma-separated or repeated)",
      collectOption,
      [],
    )
    .option("-p, --prompt <text>", "inline prompt target")
    .option(
      "--interactive",
      "create a stacked worktree and T3 Code thread without the autonomous PR loop",
      false,
    )
    .option("--repo <path>", "target repo (default: the git root of the current directory)")
    .option("--base <branch>", "base branch for jobs with no dependency")
    .option("--provider <name>", "T3 Code provider for this job", option(parseProvider))
    .option("--model <name>", "model for this job", option(parseModel))
    .option("--effort <level>", "effort for this job", option(parseEffort))
    .option("--force", "re-queue a job that already started", false)
    .action(async (target: string | undefined, options: AddOptions) => {
      if (
        target === undefined &&
        options.prompt === undefined &&
        !options.interactive &&
        isInteractive()
      ) {
        await addInteractively(options);

        return;
      }

      const resolved = resolveTargetInput(target, options, process.cwd());
      const client = await connect();
      const label = resolved.id ?? fallbackIdPrefix(resolved.target.kind);
      const job = await spin(`queuing ${label}`, () => unwrap(submit(client, resolved, options)));

      console.log(`${pc.green(job.action)} ${pc.bold(job.id)}`);
    });
}
