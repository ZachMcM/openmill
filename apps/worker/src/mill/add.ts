import {
  canTransition,
  checkGraph,
  derivedBase,
  formatBatchJobError,
  isUnstarted,
  resolveDerivedId,
  resolveRepoConfig,
  sameReusableTarget,
  savedExecution,
  validateJobId,
  type AddAction,
  type AddBatchJobResult,
  type AddBatchRequest,
  type AddBatchResult,
  type AddRequest,
  type AddResult,
  type Config,
  type ExecutionOverrides,
  type ExecutionSettings,
  type JobState,
  type JobSummary,
  type StateAddJobInput,
  type StateJob,
} from "@openmill/core";
import { ApiError } from "../http/errors.ts";
import { resolveWorkerName } from "../sys/config-store.ts";
import { gitRoot, listJobBranchIds, resolveRepoId } from "../sys/git.ts";
import type { MillDeps } from "./context.ts";
import { assertReleased, releaseSessions, type Requeue } from "./release.ts";
import { resolveRunnerSettings } from "./runner-settings.ts";

type JobErrorFormatter = (index: number, id: string | undefined, message: string) => string;

interface NormalizedRequest {
  index: number;
  request: AddRequest;
  repoId: string;
  repoPath: string;
  requestedId: string | undefined;
  explicitId: string | undefined;
  dependsOn: string[];
}

interface PlannedJob {
  index: number;
  id: string;
  repoId: string;
  repoPath: string;
  action: AddAction;
  ownedJob: StateJob | undefined;
  request: AddRequest;
  settings: ExecutionSettings;
  dependsOn: string[];
}

interface RepoBatchPlan {
  repoId: string;
  plans: PlannedJob[];
}

export async function addJob(
  ctx: MillDeps,
  request: AddRequest,
  config: Config,
): Promise<AddResult> {
  const [result] = await addJobs(
    ctx,
    { jobs: [request], rexBlock: request.rexBlock },
    (_index, _id, message) => message,
    config,
    true,
  );

  if (!result) {
    throw new Error("addJobs returned no result");
  }

  const { id, action, runner, agent } = result;

  return { id, action, runner, agent };
}

export async function addBatch(
  ctx: MillDeps,
  request: AddBatchRequest,
  config: Config,
): Promise<AddBatchResult> {
  return { jobs: await addJobs(ctx, request, formatBatchJobError, config, false) };
}

async function addJobs(
  ctx: MillDeps,
  { jobs: requests, defaults = [], rexBlock }: AddBatchRequest,
  formatError: JobErrorFormatter,
  config: Config,
  single: boolean,
): Promise<AddBatchJobResult[]> {
  const workerName = resolveWorkerName(config);
  const normalized = await normalizeRequests(requests, formatError);
  const byRepo = Map.groupBy(normalized, (item) => item.repoId);
  const branchIdsByRepo: Record<string, string[]> = {};

  for (const [repoId, items] of byRepo) {
    const repoPaths = new Set(
      items.filter((item) => item.explicitId === undefined).map((item) => item.repoPath),
    );
    const ids = new Set<string>();

    for (const repoPath of repoPaths) {
      for (const id of await listJobBranchIds(repoPath)) {
        ids.add(id);
      }
    }

    branchIdsByRepo[repoId] = [...ids];
  }

  await ctx.state.refresh();

  const existingByRepo = await loadRepoSummaries(ctx, [...byRepo.keys()]);
  const planAll = () =>
    [...byRepo].map(([repoId, items]) =>
      planRepoBatch(
        ctx,
        repoId,
        items,
        existingByRepo.get(repoId) ?? new Map(),
        branchIdsByRepo[repoId] ?? [],
        formatError,
        config,
        defaults,
      ),
    );
  const initial = planAll();
  const hasRex = initial.some(({ plans }) =>
    plans.some(({ settings }) => settings.runner === "rex"),
  );
  const rexSessionId = hasRex ? await ctx.runners.rex?.callerSessionId?.(rexBlock) : null;
  const localRequeues = requeues(initial, formatError);
  const released = await releaseSessions(ctx, localRequeues);

  if (localRequeues.length > 0 || requests.some((request) => request.force)) {
    await ctx.state.refresh();
    assertReleased(ctx, requeues(planAll(), formatError), released);
  }

  const ordered = initial
    .flatMap((batch) => batch.plans)
    .toSorted((left, right) => left.index - right.index);
  const stateJobs: StateAddJobInput[] = ordered.map((plan) => ({
    repoId: plan.repoId,
    repoPath: plan.repoPath,
    target: plan.request.target,
    ...(plan.request.id !== undefined ? { id: plan.request.id } : {}),
    idSource: plan.request.idSource,
    dependsOn: plan.dependsOn,
    interactive: plan.request.interactive,
    ...(plan.request.base !== undefined ? { base: plan.request.base } : {}),
    ...(plan.ownedJob && plan.ownedJob.runner === plan.settings.runner
      ? { worktreePath: plan.ownedJob.worktreePath }
      : {}),
    worktreesDir: ctx.paths.worktreesDir,
    runner: plan.settings.runner,
    agent: plan.settings.agent,
    model: plan.settings.model,
    effort: plan.settings.effort,
    rexSessionId: plan.settings.runner === "rex" ? (rexSessionId ?? null) : null,
    force: plan.request.force,
  }));

  let results: AddBatchJobResult[];

  if (single && stateJobs.length === 1) {
    const job = stateJobs[0]!;
    const added = await ctx.state.client().jobs.add({
      ...job,
      workerId: ctx.workerId,
      workerName,
      existingBranchIds: branchIdsByRepo[job.repoId] ?? [],
    });

    results = [{ ...added, dependsOn: ordered[0]!.dependsOn }];
  } else {
    const response = await ctx.state.client().jobs.addBatch({
      workerId: ctx.workerId,
      workerName,
      existingBranchIdsByRepo: branchIdsByRepo,
      worktreesDir: ctx.paths.worktreesDir,
      jobs: stateJobs,
    });

    results = response.jobs;
  }

  await ctx.state.refresh();
  ctx.onSchedule();

  return results;
}

async function normalizeRequests(
  requests: readonly AddRequest[],
  formatError: JobErrorFormatter,
): Promise<NormalizedRequest[]> {
  const repoRoots = new Map<string, string>();
  const repoIds = new Map<string, string>();
  const normalized: NormalizedRequest[] = [];

  for (const [index, request] of requests.entries()) {
    let requestedId: string | undefined;

    if (request.id !== undefined) {
      const validId = validateJobId(request.id);

      if (!validId.ok) {
        throw new ApiError(400, formatError(index, request.id, validId.error));
      }

      requestedId = validId.value;
    }

    if (request.target.kind === "none" && !request.interactive) {
      throw new ApiError(
        400,
        formatError(index, requestedId, "a target is required unless interactive mode is enabled"),
      );
    }

    if (request.target.kind === "prompt" && request.target.text.trim() === "") {
      throw new ApiError(400, formatError(index, requestedId, "prompt must not be empty"));
    }

    const dependsOnSet = new Set<string>();

    for (const rawDep of request.dependsOn) {
      const validDep = validateJobId(rawDep);

      if (!validDep.ok) {
        throw new ApiError(
          400,
          formatError(index, requestedId, `invalid dependency: ${validDep.error}`),
        );
      }

      dependsOnSet.add(validDep.value);
    }

    let repoPath = repoRoots.get(request.repo);

    if (repoPath === undefined) {
      try {
        repoPath = await gitRoot(request.repo);
      } catch {
        throw new ApiError(
          400,
          formatError(
            index,
            requestedId,
            `${request.repo} is not inside a git repository; pass --repo`,
          ),
        );
      }

      repoRoots.set(request.repo, repoPath);
    }

    let repoId = repoIds.get(repoPath);

    if (repoId === undefined) {
      repoId = await resolveRepoId(repoPath);
      repoIds.set(repoPath, repoId);
    }

    normalized.push({
      index,
      request,
      repoId,
      repoPath,
      requestedId,
      explicitId: request.idSource === "explicit" ? requestedId : undefined,
      dependsOn: [...dependsOnSet],
    });
  }

  return normalized;
}

async function loadRepoSummaries(
  ctx: MillDeps,
  repoIds: readonly string[],
): Promise<Map<string, Map<string, JobSummary>>> {
  const result = new Map<string, Map<string, JobSummary>>();

  await Promise.all(
    repoIds.map(async (repoId) => {
      const { jobs } = await ctx.state.client().jobs.list({ repoId, all: "true" });

      result.set(repoId, new Map(jobs.map((job) => [job.id, job])));
    }),
  );

  return result;
}

// An unstarted job that switches runners may still hold a worktree from a launch that failed.
function requeues(batches: readonly RepoBatchPlan[], formatError: JobErrorFormatter): Requeue[] {
  return batches
    .flatMap(({ plans }) => plans)
    .flatMap(({ index, id, action, ownedJob, settings }) =>
      ownedJob && (action === "requeued" || ownedJob.runner !== settings.runner)
        ? {
            job: ownedJob,
            runner: settings.runner,
            conflict: (message: string) => new ApiError(409, formatError(index, id, message)),
          }
        : [],
    );
}

function planRepoBatch(
  ctx: MillDeps,
  repoId: string,
  items: readonly NormalizedRequest[],
  existingSummary: ReadonlyMap<string, JobSummary>,
  branchIds: readonly string[],
  formatError: JobErrorFormatter,
  config: Config,
  defaults: readonly ExecutionOverrides[],
): RepoBatchPlan {
  const owned = ctx.state.ownedJobs();
  const ownedById = new Map(
    owned.filter((job) => job.repoId === repoId).map((job) => [job.id, job]),
  );
  const repoPaths = new Set(items.map((item) => item.repoPath));
  const checkoutIds = owned
    .filter((job) => job.repoId !== repoId && repoPaths.has(job.repoPath))
    .map((job) => job.id);
  const explicitIds = new Set<string>();

  for (const item of items) {
    if (item.explicitId === undefined) {
      continue;
    }

    if (explicitIds.has(item.explicitId)) {
      throw new ApiError(
        400,
        formatError(item.index, item.explicitId, `duplicate job id "${item.explicitId}" in batch`),
      );
    }

    explicitIds.add(item.explicitId);
  }

  const taken = new Set([
    ...existingSummary.keys(),
    ...ownedById.keys(),
    ...checkoutIds,
    ...branchIds,
    ...explicitIds,
  ]);
  const plannedIds = new Set<string>();
  const plannedDerived: Array<{ id: string; target: AddRequest["target"] }> = [];
  const plans: PlannedJob[] = [];

  for (const item of items) {
    let id: string;

    if (item.explicitId !== undefined) {
      id = item.explicitId;
    } else {
      const base = derivedBase(item.request.target);
      const duplicate = plannedDerived.find((planned) =>
        sameReusableTarget(planned.target, item.request.target, base),
      );

      if (duplicate) {
        throw new ApiError(
          400,
          formatError(item.index, duplicate.id, `duplicate target for ${duplicate.id} in batch`),
        );
      }

      id = resolveDerivedId(item.request.target, item.requestedId, ownedById, taken);
      taken.add(id);
      plannedDerived.push({ id, target: item.request.target });
    }

    if (plannedIds.has(id)) {
      throw new ApiError(400, formatError(item.index, id, `duplicate job id "${id}" in batch`));
    }

    plannedIds.add(id);

    const competing = owned.find(
      (other) => other.repoId !== repoId && other.repoPath === item.repoPath && other.id === id,
    );

    if (competing) {
      throw new ApiError(
        409,
        formatError(
          item.index,
          id,
          `job ${id} already exists on ${item.repoPath} under ${competing.repoId} (${competing.state})`,
        ),
      );
    }

    const ownedJob = ownedById.get(id);
    const existing = ownedJob ?? existingSummary.get(id);
    let action: AddAction;

    if (!existing) {
      action = "added";
    } else if (isUnstarted(existing)) {
      action = "updated";
    } else if (item.request.force) {
      // awaiting_push can't be requeued, but starting the job over from scratch is still allowed.
      if (
        existing.state !== "awaiting_push" &&
        !canTransition(existing.state as JobState, "queued")
      ) {
        throw new ApiError(
          409,
          formatError(item.index, id, `${id} is ${existing.state} and can't be re-queued`),
        );
      }

      action = "requeued";
    } else {
      throw new ApiError(
        409,
        formatError(
          item.index,
          id,
          `already started: ${id} (${existing.state}). Pass --force to re-queue.`,
        ),
      );
    }

    // A queued job keeps the settings it was added with, even if the config has changed since.
    const repo = resolveRepoConfig(config, item.repoPath);
    const saved = action === "updated" && ownedJob && savedExecution(ownedJob);
    const base = saved ? { ...saved, runners: repo.runners } : repo;
    const settings = resolveRunnerSettings(ctx.runners, base, [...defaults, item.request]);

    if (!settings.ok) {
      throw new ApiError(400, formatError(item.index, id, settings.error));
    }

    plans.push({
      index: item.index,
      id,
      repoId,
      repoPath: item.repoPath,
      action,
      ownedJob,
      request: item.request,
      settings: settings.value,
      dependsOn: item.dependsOn,
    });
  }

  // Validate the dependency graph before closing any local sessions for --force requeues.
  const graph = new Map<string, string[]>(
    [...existingSummary.values()].map((job) => [job.id, [...job.dependsOn]]),
  );

  for (const plan of plans) {
    graph.set(plan.id, plan.dependsOn);
  }

  for (const plan of plans) {
    for (const depId of plan.dependsOn) {
      if (!graph.has(depId)) {
        throw new ApiError(400, `${plan.id} depends on unknown job ${depId}`);
      }
    }
  }

  const check = checkGraph(graph, graph.keys());

  if (!check.ok) {
    throw new ApiError(400, check.error);
  }

  return { repoId, plans };
}
