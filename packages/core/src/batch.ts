import { z } from "zod";
import { executionOverridesSchema } from "./api.ts";
import { isRecord, type ParsedValue } from "./config.ts";
import type { ExecutionOverrides } from "./execution.ts";
import { ancestors, findCycle, stackParent } from "./graph.ts";
import { parseTarget, validateJobId, type IdSource, type JobTarget } from "./targets.ts";

const nonEmptyTrimmedString = z
  .string()
  .transform((value) => value.trim())
  .refine((value) => value !== "", "must not be empty");

const batchDefaultsShape = {
  repo: nonEmptyTrimmedString.optional(),
  base: nonEmptyTrimmedString.optional(),
  ...executionOverridesSchema.shape,
  force: z.boolean().optional(),
};

const batchJobInputSchema = z.strictObject({
  target: z.string().optional(),
  prompt: z.string().optional(),
  id: z.string().optional(),
  deps: z.array(z.string()).default([]),
  interactive: z.boolean().default(false),
  ...batchDefaultsShape,
});

const batchArrayInputSchema = z
  .array(batchJobInputSchema)
  .min(1, "batch must contain at least one job");

const batchObjectInputSchema = z.strictObject({
  $schema: z.string().optional(),
  ...batchDefaultsShape,
  jobs: batchArrayInputSchema,
});

type BatchJobInput = z.infer<typeof batchJobInputSchema>;

export interface BatchDefaults extends ExecutionOverrides {
  repo?: string;
  base?: string;
  force?: boolean;
}

export interface ParseBatchOptions {
  defaults?: BatchDefaults;
  resolveRepo?: (repo: string | undefined) => string;
}

export interface ParsedBatchJob extends ExecutionOverrides {
  index: number;
  id: string | undefined;
  idSource: IdSource;
  target: JobTarget;
  dependsOn: string[];
  interactive: boolean;
  repo: string | undefined;
  base: string | undefined;
  force: boolean;
}

export interface ParsedBatch {
  // From lowest to highest precedence, all below each job's own settings.
  defaults: ExecutionOverrides[];
  jobs: ParsedBatchJob[];
}

function formatZodIssues(error: z.ZodError, prefix = ""): string {
  return error.issues
    .map((issue) => {
      const path = formatIssuePath(issue.path, prefix);
      const renamed = issue.code === "unrecognized_keys" && issue.keys.includes("provider");
      const message = renamed ? `${issue.message}; "provider" is now "agent"` : issue.message;

      return path ? `${path}: ${message}` : message;
    })
    .join("; ");
}

function formatIssuePath(segments: readonly PropertyKey[], prefix: string): string {
  let path = prefix;

  for (const segment of segments) {
    if (typeof segment === "number") {
      path = `${path}[${segment}]`;
    } else {
      const key = String(segment);

      path = path ? `${path}.${key}` : key;
    }
  }

  return path;
}

export function formatBatchJobError(index: number, id: string | undefined, error: string): string {
  const label = id ? `jobs[${index}] (${id})` : `jobs[${index}]`;

  return `${label}: ${error}`;
}

function parseDeps(raw: readonly string[]): ParsedValue<string[]> {
  const deps = new Set<string>();

  for (const entry of raw) {
    const trimmed = entry.trim();

    if (trimmed === "") {
      return { ok: false, error: "deps must not contain empty job IDs" };
    }

    const valid = validateJobId(trimmed);

    if (!valid.ok) {
      return { ok: false, error: `invalid dependency: ${valid.error}` };
    }

    deps.add(valid.value);
  }

  return { ok: true, value: [...deps] };
}

function checkBatchRepoGraph(jobs: readonly ParsedBatchJob[]): ParsedValue<void> {
  const explicitGraph = new Map<string, string[]>();

  for (const job of jobs) {
    if (job.idSource !== "explicit" || job.id === undefined) {
      continue;
    }

    if (explicitGraph.has(job.id)) {
      return {
        ok: false,
        error: formatBatchJobError(job.index, job.id, `duplicate job id "${job.id}" in batch`),
      };
    }

    explicitGraph.set(job.id, job.dependsOn);
  }

  const cycle = findCycle(explicitGraph);

  if (cycle) {
    return { ok: false, error: `dependency cycle: ${cycle.join(" -> ")}` };
  }

  for (const [id, deps] of explicitGraph) {
    if (deps.length < 2) {
      continue;
    }

    const reachable = ancestors(explicitGraph, id);

    if (![...reachable].every((dep) => explicitGraph.has(dep))) {
      continue;
    }

    if (stackParent(explicitGraph, id) === undefined) {
      return {
        ok: false,
        error: `${id} depends on ${deps.join(", ")}, which don't form one ancestor chain, so there is no single branch to stack on`,
      };
    }
  }

  return { ok: true, value: undefined };
}

function executionOverrides({ runner, agent, model, effort }: BatchDefaults): ExecutionOverrides {
  return { runner, agent, model, effort };
}

export function parseBatchInput(
  raw: unknown,
  { defaults = {}, resolveRepo }: ParseBatchOptions = {},
): ParsedValue<ParsedBatch> {
  let topLevel: BatchDefaults;
  let rawJobs: BatchJobInput[];

  if (Array.isArray(raw)) {
    const parsed = batchArrayInputSchema.safeParse(raw);

    if (!parsed.success) {
      return { ok: false, error: formatZodIssues(parsed.error, "jobs") };
    }

    topLevel = {};
    rawJobs = parsed.data;
  } else if (isRecord(raw)) {
    const parsed = batchObjectInputSchema.safeParse(raw);

    if (!parsed.success) {
      return { ok: false, error: formatZodIssues(parsed.error) };
    }

    const { jobs: parsedJobs, $schema: _schema, ...rest } = parsed.data;

    topLevel = rest;
    rawJobs = parsedJobs;
  } else {
    return {
      ok: false,
      error: "batch JSON must be an object with a jobs array or an array of jobs",
    };
  }

  const jobs: ParsedBatchJob[] = [];

  for (const [index, job] of rawJobs.entries()) {
    const parsedTarget = parseTarget({
      target: job.target,
      prompt: job.prompt,
      id: job.id,
      interactive: job.interactive,
    });

    if (!parsedTarget.ok) {
      return { ok: false, error: formatBatchJobError(index, job.id, parsedTarget.error) };
    }

    const parsedDeps = parseDeps(job.deps);

    if (!parsedDeps.ok) {
      return {
        ok: false,
        error: formatBatchJobError(index, parsedTarget.value.id, parsedDeps.error),
      };
    }

    const rawRepo = job.repo ?? defaults.repo ?? topLevel.repo;
    const repo = resolveRepo ? resolveRepo(rawRepo) : rawRepo;

    jobs.push({
      index,
      id: parsedTarget.value.id,
      idSource: parsedTarget.value.idSource,
      target: parsedTarget.value.target,
      dependsOn: parsedDeps.value,
      interactive: job.interactive,
      repo,
      base: job.base ?? defaults.base ?? topLevel.base,
      ...executionOverrides(job),
      force: defaults.force ? true : (job.force ?? topLevel.force ?? false),
    });
  }

  const byRepo = Map.groupBy(jobs, (job) => job.repo ?? "");

  for (const repoJobs of byRepo.values()) {
    const checked = checkBatchRepoGraph(repoJobs);

    if (!checked.ok) {
      return checked;
    }
  }

  return {
    ok: true,
    value: { defaults: [topLevel, defaults].map(executionOverrides), jobs },
  };
}

export function parseBatchJson(
  text: string,
  options: ParseBatchOptions = {},
): ParsedValue<ParsedBatch> {
  if (text.trim() === "") {
    return { ok: false, error: "batch input is empty" };
  }

  let parsed: unknown;

  try {
    parsed = JSON.parse(text);
  } catch (error) {
    return {
      ok: false,
      error: `invalid batch JSON: ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  return parseBatchInput(parsed, options);
}
