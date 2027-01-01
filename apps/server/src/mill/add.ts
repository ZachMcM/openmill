import {
  FINISHED_STATES,
  SESSION_STATES,
  branchName,
  canTransition,
  checkGraph,
  formatBatchJobError,
  isUnstarted,
  resolveRepoConfig,
  savedExecution,
  worktreePath,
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
} from "@openmill/core";
import {
  insertJob,
  latestRun,
  listJobs,
  setDependencies,
  updateJob,
  updateRun,
  type Job,
  type Queryable,
} from "@openmill/db";
import { ApiError } from "../http/validate.ts";
import { resolveWorkerName } from "../sys/config-store.ts";
import { listJobBranchIds } from "../sys/git.ts";
import type { MillDeps } from "./context.ts";
import {
  derivedBase,
  normalizeAddRequests,
  resolveDerivedId,
  sameReusableTarget,
  targetRef,
  type JobErrorFormatter,
  type NormalizedAddRequest,
} from "./job-id.ts";
import { assertReleased, releaseSessions, type Requeue } from "./release.ts";
import { resolveRunnerSettings } from "./runner-settings.ts";
import { repoGraph } from "./session.ts";

interface PlannedJob {
  index: number;
  id: string;
  repoPath: string;
  action: AddAction;
  job: Job | undefined;
  request: AddRequest;
  settings: ExecutionSettings;
  dependsOn: string[];
}

interface RepoBatchPlan {
  repoId: string;
  existing: Map<string, Job>;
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
  return { jobs: await addJobs(ctx, request, formatBatchJobError, config) };
}

async function addJobs(
  ctx: MillDeps,
  { jobs: requests, defaults = [], rexBlock }: AddBatchRequest,
  formatError: JobErrorFormatter,
  config: Config,
): Promise<AddBatchJobResult[]> {
  const { db, paths } = ctx;
  const workerName = resolveWorkerName(config);
  const normalized = await normalizeAddRequests(requests, formatError);
  const byRepo = Map.groupBy(normalized, (item) => item.repoId);
  const branchIdsByRepo = new Map<string, string[]>();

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

    branchIdsByRepo.set(repoId, [...ids]);
  }

  const planAll = (source: Queryable) =>
    [...byRepo].map(([repoId, items]) =>
      planRepoBatch(
        ctx,
        source,
        repoId,
        items,
        branchIdsByRepo.get(repoId) ?? [],
        formatError,
        config,
        defaults,
      ),
    );
  const initial = planAll(db);
  const hasRex = initial.some(({ plans }) =>
    plans.some(({ settings }) => settings.runner === "rex"),
  );
  const rexSessionId = hasRex ? await ctx.runners.rex?.callerSessionId?.(rexBlock) : null;
  const released = await releaseSessions(ctx, requeues(initial, formatError));

  const results = db.transaction((tx) => {
    const repoBatches = planAll(tx);

    assertReleased(ctx, requeues(repoBatches, formatError), released);

    for (const { repoId, existing, plans } of repoBatches) {
      const keyById = new Map<string, number>();

      for (const [id, job] of existing) {
        keyById.set(id, job.key);
      }

      const written: Array<{ jobKey: number; plan: PlannedJob }> = [];

      for (const plan of plans) {
        const fields = {
          ...jobFields(plan.request),
          ...plan.settings,
          rexSessionId: plan.settings.runner === "rex" ? (rexSessionId ?? null) : null,
          ...(plan.job && plan.job.runner !== plan.settings.runner
            ? {
                worktreePath: worktreePath(paths, plan.job.repoPath, plan.id),
                agentSessionId: null,
              }
            : {}),
        };
        let jobKey: number;

        if (!plan.job) {
          const row = insertJob(tx, {
            id: plan.id,
            repoId,
            repoPath: plan.repoPath,
            branchName: branchName(plan.id),
            worktreePath: worktreePath(paths, plan.repoPath, plan.id),
            workerId: ctx.workerId,
            workerName,
            ...fields,
          });

          jobKey = row.key;
        } else if (plan.action === "updated") {
          updateJob(tx, plan.job.key, fields);
          jobKey = plan.job.key;
        } else {
          const run = latestRun(tx, plan.job.key);

          if (run && !run.endedAt && SESSION_STATES.includes(plan.job.state as JobState)) {
            updateRun(tx, run.id, {
              endedAt: run.endedAt ?? new Date(),
              result: { status: "cancelled", reason: "re-queued with --force" },
            });
          }

          updateJob(tx, plan.job.key, {
            ...fields,
            workerId: ctx.workerId,
            workerName,
            pendingAction: null,
            state: "queued",
            baseBranch: null,
            prBaseBranch: null,
            blockedReason: null,
            pendingInputReason: null,
            waitReason: null,
            prUrl: null,
            prTitle: null,
            threadId: null,
            sessionLabel: null,
            threadLink: null,
            agentSessionId: null,
            takeover: null,
            nextRun: null,
            restack: null,
          });
          jobKey = plan.job.key;
        }

        keyById.set(plan.id, jobKey);
        written.push({ jobKey, plan });
      }

      for (const { jobKey, plan } of written) {
        const dependsOnKeys = plan.dependsOn.map((depId) => {
          const depKey = keyById.get(depId);

          if (depKey === undefined) {
            throw new ApiError(400, `${plan.id} depends on unknown job ${depId}`);
          }

          return depKey;
        });

        setDependencies(tx, jobKey, dependsOnKeys);
      }
    }

    return repoBatches
      .flatMap((repoBatch) => repoBatch.plans)
      .toSorted((left, right) => left.index - right.index)
      .map(({ id, action, dependsOn, settings }) => ({
        id,
        action,
        runner: settings.runner,
        agent: settings.agent,
        dependsOn,
      }));
  });

  ctx.onSchedule();

  return results;
}

// An unstarted job that switches runners may still hold a worktree from a launch that failed.
function requeues(batches: readonly RepoBatchPlan[], formatError: JobErrorFormatter): Requeue[] {
  return batches
    .flatMap(({ plans }) => plans)
    .flatMap(({ index, id, action, job, settings }) =>
      job && (action === "requeued" || job.runner !== settings.runner)
        ? {
            job,
            runner: settings.runner,
            conflict: (message: string) => new ApiError(409, formatError(index, id, message)),
          }
        : [],
    );
}

function planRepoBatch(
  ctx: MillDeps,
  tx: Queryable,
  repoId: string,
  items: readonly NormalizedAddRequest[],
  branchIds: readonly string[],
  formatError: JobErrorFormatter,
  config: Config,
  defaults: readonly ExecutionOverrides[],
): RepoBatchPlan {
  const allJobs = listJobs(tx);
  const existing = new Map(
    allJobs.filter((job) => job.repoId === repoId).map((job) => [job.id, job]),
  );
  const repoPaths = new Set(items.map((item) => item.repoPath));
  const checkoutIds = allJobs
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

  const taken = new Set([...existing.keys(), ...checkoutIds, ...branchIds, ...explicitIds]);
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

      id = resolveDerivedId(item.request.target, item.requestedId, existing, taken);
      taken.add(id);
      plannedDerived.push({ id, target: item.request.target });
    }

    if (plannedIds.has(id)) {
      throw new ApiError(400, formatError(item.index, id, `duplicate job id "${id}" in batch`));
    }

    plannedIds.add(id);

    const competing = allJobs.find(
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

    for (const depId of item.dependsOn) {
      const competingDep = allJobs.find(
        (other) =>
          other.repoId !== repoId && other.repoPath === item.repoPath && other.id === depId,
      );

      if (competingDep) {
        throw new ApiError(
          409,
          formatError(
            item.index,
            id,
            `dependency ${depId} also exists on ${item.repoPath} under ${competingDep.repoId} (${competingDep.state})`,
          ),
        );
      }
    }

    const job = existing.get(id);
    let action: AddAction;

    if (!job) {
      action = "added";
    } else if (isUnstarted(job)) {
      action = "updated";
    } else if (item.request.force) {
      // awaiting_push can't be requeued, but starting the job over from scratch is still allowed.
      if (job.state !== "awaiting_push" && !canTransition(job.state as JobState, "queued")) {
        throw new ApiError(
          409,
          formatError(item.index, id, `${id} is ${job.state} and can't be re-queued`),
        );
      }

      action = "requeued";
    } else {
      throw new ApiError(
        409,
        formatError(
          item.index,
          id,
          `already started: ${id} (${job.state}). Pass --force to re-queue.`,
        ),
      );
    }

    // A queued job keeps the settings it was added with, even if the config has changed since.
    const base =
      (action === "updated" && job && savedExecution(job)) ||
      resolveRepoConfig(config, item.repoPath);
    const settings = resolveRunnerSettings(ctx.runners, base, [...defaults, item.request]);

    if (!settings.ok) {
      throw new ApiError(400, formatError(item.index, id, settings.error));
    }

    const repoPath = job?.repoPath ?? item.repoPath;
    const collision = checkoutCollision(allJobs, {
      id,
      repoPath,
      existingKey: job?.key,
      branch: job ? job.branchName : branchName(id),
      worktree:
        !job || job.runner !== settings.value.runner
          ? worktreePath(ctx.paths, repoPath, id)
          : job.worktreePath,
    });

    if (collision !== undefined) {
      throw new ApiError(409, formatError(item.index, id, collision));
    }

    plans.push({
      index: item.index,
      id,
      repoPath: item.repoPath,
      action,
      job,
      request: item.request,
      settings: settings.value,
      dependsOn: item.dependsOn,
    });
  }

  const graph = repoGraph(tx, repoId);

  for (const plan of plans) {
    graph.set(plan.id, plan.dependsOn);
  }

  const check = checkGraph(graph, graph.keys());

  if (!check.ok) {
    throw new ApiError(400, check.error);
  }

  return { repoId, existing, plans };
}

function checkoutCollision(
  allJobs: readonly Job[],
  target: {
    id: string;
    repoPath: string;
    existingKey: number | undefined;
    branch: string;
    worktree: string;
  },
): string | undefined {
  for (const other of allJobs) {
    if (other.key === target.existingKey) {
      continue;
    }

    if (other.worktreePath === target.worktree) {
      return `worktree ${target.worktree} is already used by job ${other.id} (${other.state})`;
    }

    if (
      other.repoPath === target.repoPath &&
      other.branchName === target.branch &&
      !FINISHED_STATES.includes(other.state as JobState)
    ) {
      return `branch ${JSON.stringify(target.branch)} is already tracked by job ${other.id} (${other.state})`;
    }
  }

  return undefined;
}

function jobFields(request: AddRequest) {
  return {
    targetKind: request.target.kind,
    targetRef: targetRef(request.target),
    interactive: request.interactive,
    ...(request.base ? { requestedBase: request.base } : {}),
  };
}
