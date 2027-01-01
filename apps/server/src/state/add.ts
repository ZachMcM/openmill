import {
  SESSION_STATES,
  branchName,
  canTransition,
  checkGraph,
  isUnstarted,
  validateJobId,
  worktreePathForDir,
  type AddAction,
  type AddBatchJobResult,
  type JobState,
  type StateAddBatchRequest,
  type StateAddJobInput,
} from "@openmill/core";
import {
  deleteObservation,
  insertJob,
  latestRun,
  listJobs,
  setDependencies,
  updateJob,
  updateRun,
  type Db,
  type Job,
  type Queryable,
} from "@openmill/db";
import { StateApiError } from "./errors.ts";
import { recomputeRepoWaiting, repoGraph } from "./graph.ts";
import {
  checkoutCollision,
  competingCheckoutError,
  derivedBase,
  resolveDerivedId,
  sameReusableTarget,
  targetRef,
} from "./job-id.ts";

export type JobErrorFormatter = (index: number, id: string | undefined, message: string) => string;

interface NormalizedJob {
  index: number;
  input: StateAddJobInput;
  requestedId: string | undefined;
  explicitId: string | undefined;
  dependsOn: string[];
}

interface PlannedJob {
  index: number;
  id: string;
  action: AddAction;
  job: Job | undefined;
  input: StateAddJobInput;
  worktreePath: string;
  dependsOn: string[];
}

interface RepoBatchPlan {
  repoId: string;
  existing: Map<string, Job>;
  plans: PlannedJob[];
}

export function addStateJobs(
  db: Db,
  request: StateAddBatchRequest,
  formatError: JobErrorFormatter,
): AddBatchJobResult[] {
  const normalized = normalizeJobs(request.jobs, formatError);
  const byRepo = Map.groupBy(normalized, (item) => item.input.repoId);
  const branchIdsByRepo = request.existingBranchIdsByRepo ?? {};

  return db.transaction((tx) => {
    const repoBatches = [...byRepo].map(([repoId, items]) =>
      planRepoBatch(
        tx,
        repoId,
        items,
        branchIdsByRepo[repoId] ?? [],
        request.workerId,
        request.worktreesDir,
        formatError,
      ),
    );

    for (const { repoId, existing, plans } of repoBatches) {
      const keyById = new Map<string, number>();

      for (const [id, job] of existing) {
        keyById.set(id, job.key);
      }

      const written: Array<{ jobKey: number; plan: PlannedJob }> = [];

      for (const plan of plans) {
        const jobKey = writePlannedJob(tx, repoId, plan, request.workerId, request.workerName);

        keyById.set(plan.id, jobKey);
        written.push({ jobKey, plan });
      }

      for (const { jobKey, plan } of written) {
        const dependsOnKeys = plan.dependsOn.map((depId) => {
          const depKey = keyById.get(depId);

          if (depKey === undefined) {
            throw new StateApiError(400, `${plan.id} depends on unknown job ${depId}`);
          }

          return depKey;
        });

        setDependencies(tx, jobKey, dependsOnKeys);
      }

      recomputeRepoWaiting(tx, repoId);
    }

    return repoBatches
      .flatMap((batch) => batch.plans)
      .toSorted((left, right) => left.index - right.index)
      .map(({ id, action, dependsOn, input, job }) => ({
        id,
        action,
        runner: input.runner,
        agent:
          action === "updated" && input.agent === undefined
            ? (job?.agent ?? null)
            : (input.agent ?? null),
        dependsOn,
      }));
  });
}

function writePlannedJob(
  tx: Queryable,
  repoId: string,
  plan: PlannedJob,
  workerId: string,
  workerName: string,
): number {
  const { input } = plan;
  const targetFields = {
    targetKind: input.target.kind,
    targetRef: targetRef(input.target),
    interactive: input.interactive ?? false,
    ...(input.base ? { requestedBase: input.base } : {}),
  };

  if (!plan.job) {
    return insertJob(tx, {
      id: plan.id,
      repoId,
      repoPath: input.repoPath,
      branchName: branchName(plan.id),
      worktreePath: plan.worktreePath,
      workerId,
      workerName,
      runner: input.runner,
      agent: input.agent ?? null,
      model: input.model ?? null,
      effort: input.effort ?? null,
      rexSessionId: input.rexSessionId ?? null,
      ...targetFields,
    }).key;
  }

  if (plan.action === "updated") {
    updateJob(tx, plan.job.key, {
      ...targetFields,
      worktreePath: plan.worktreePath,
      workerId,
      workerName,
      runner: input.runner,
      ...(input.agent !== undefined ? { agent: input.agent } : {}),
      ...(input.model !== undefined ? { model: input.model } : {}),
      ...(input.effort !== undefined ? { effort: input.effort } : {}),
      ...(input.rexSessionId !== undefined ? { rexSessionId: input.rexSessionId } : {}),
      ...(plan.job.runner !== input.runner ? { agentSessionId: null } : {}),
    });

    return plan.job.key;
  }

  const run = latestRun(tx, plan.job.key);

  if (run && !run.endedAt && SESSION_STATES.includes(plan.job.state as JobState)) {
    updateRun(tx, run.id, {
      endedAt: run.endedAt ?? new Date(),
      result: { status: "cancelled", reason: "re-queued with --force" },
    });
  }

  // Drop any cached PR observation so a delayed poll for the old PR cannot affect the new run.
  deleteObservation(tx, plan.job.key);

  updateJob(tx, plan.job.key, {
    ...targetFields,
    worktreePath: plan.worktreePath,
    workerId,
    workerName,
    runner: input.runner,
    agent: input.agent ?? null,
    model: input.model ?? null,
    effort: input.effort ?? null,
    rexSessionId: input.rexSessionId ?? null,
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

  return plan.job.key;
}

function normalizeJobs(
  jobs: readonly StateAddJobInput[],
  formatError: JobErrorFormatter,
): NormalizedJob[] {
  const normalized: NormalizedJob[] = [];

  for (const [index, input] of jobs.entries()) {
    let requestedId: string | undefined;

    if (input.id !== undefined) {
      const validId = validateJobId(input.id);

      if (!validId.ok) {
        throw new StateApiError(400, formatError(index, input.id, validId.error));
      }

      requestedId = validId.value;
    }

    const interactive = input.interactive ?? false;

    if (input.target.kind === "none" && !interactive) {
      throw new StateApiError(
        400,
        formatError(index, requestedId, "a target is required unless interactive mode is enabled"),
      );
    }

    if (input.target.kind === "prompt" && input.target.text.trim() === "") {
      throw new StateApiError(400, formatError(index, requestedId, "prompt must not be empty"));
    }

    const dependsOnSet = new Set<string>();

    for (const rawDep of input.dependsOn ?? []) {
      const validDep = validateJobId(rawDep);

      if (!validDep.ok) {
        throw new StateApiError(
          400,
          formatError(index, requestedId, `invalid dependency: ${validDep.error}`),
        );
      }

      dependsOnSet.add(validDep.value);
    }

    normalized.push({
      index,
      input,
      requestedId,
      explicitId: (input.idSource ?? "explicit") === "explicit" ? requestedId : undefined,
      dependsOn: [...dependsOnSet],
    });
  }

  return normalized;
}

function resolveWorktreePath(
  input: Pick<StateAddJobInput, "repoPath" | "worktreePath" | "worktreesDir">,
  batchWorktreesDir: string | undefined,
  id: string,
  existing: Job | undefined,
): string | undefined {
  if (input.worktreePath !== undefined) {
    return input.worktreePath;
  }

  const dir = input.worktreesDir ?? batchWorktreesDir;

  if (dir !== undefined) {
    return worktreePathForDir(dir, existing?.repoPath ?? input.repoPath, id);
  }

  return existing?.worktreePath;
}

function planRepoBatch(
  tx: Queryable,
  repoId: string,
  items: readonly NormalizedJob[],
  branchIds: readonly string[],
  workerId: string,
  batchWorktreesDir: string | undefined,
  formatError: JobErrorFormatter,
): RepoBatchPlan {
  const allJobs = listJobs(tx);
  const existing = new Map(
    allJobs.filter((job) => job.repoId === repoId).map((job) => [job.id, job]),
  );
  const repoPaths = new Set(items.map((item) => item.input.repoPath));
  const checkoutIds = allJobs
    .filter((job) => job.repoId !== repoId && repoPaths.has(job.repoPath))
    .map((job) => job.id);
  const explicitIds = new Set<string>();

  for (const item of items) {
    if (item.explicitId === undefined) {
      continue;
    }

    if (explicitIds.has(item.explicitId)) {
      throw new StateApiError(
        400,
        formatError(item.index, item.explicitId, `duplicate job id "${item.explicitId}" in batch`),
      );
    }

    explicitIds.add(item.explicitId);
  }

  const taken = new Set([...existing.keys(), ...checkoutIds, ...branchIds, ...explicitIds]);
  const plannedIds = new Set<string>();
  const plannedDerived: Array<{ id: string; target: StateAddJobInput["target"] }> = [];
  const plans: PlannedJob[] = [];

  for (const item of items) {
    let id: string;

    if (item.explicitId !== undefined) {
      id = item.explicitId;
    } else {
      const base = derivedBase(item.input.target);
      const duplicate = plannedDerived.find((planned) =>
        sameReusableTarget(planned.target, item.input.target, base),
      );

      if (duplicate) {
        throw new StateApiError(
          400,
          formatError(item.index, duplicate.id, `duplicate target for ${duplicate.id} in batch`),
        );
      }

      id = resolveDerivedId(item.input.target, item.requestedId, existing, taken);
      taken.add(id);
      plannedDerived.push({ id, target: item.input.target });
    }

    if (plannedIds.has(id)) {
      throw new StateApiError(
        400,
        formatError(item.index, id, `duplicate job id "${id}" in batch`),
      );
    }

    plannedIds.add(id);

    const competing = competingCheckoutError(
      allJobs,
      repoId,
      item.input.repoPath,
      id,
      item.dependsOn,
    );

    if (competing !== undefined) {
      throw new StateApiError(409, formatError(item.index, id, competing));
    }

    const job = existing.get(id);
    let action: AddAction;

    if (!job) {
      action = "added";
    } else if (isUnstarted(job)) {
      action = "updated";
    } else if (item.input.force) {
      if (job.workerId !== null && job.workerId !== workerId) {
        throw new StateApiError(
          409,
          formatError(
            item.index,
            id,
            `${id} belongs to worker ${job.workerName ?? job.workerId}; cancel and prune it first, or re-queue with --force on that worker`,
          ),
        );
      }

      if (job.state !== "awaiting_push" && !canTransition(job.state as JobState, "queued")) {
        throw new StateApiError(
          409,
          formatError(item.index, id, `${id} is ${job.state} and can't be re-queued`),
        );
      }

      action = "requeued";
    } else {
      throw new StateApiError(
        409,
        formatError(
          item.index,
          id,
          `already started: ${id} (${job.state}). Pass --force to re-queue.`,
        ),
      );
    }

    const resolvedWorktree = resolveWorktreePath(item.input, batchWorktreesDir, id, job);

    if (!resolvedWorktree) {
      throw new StateApiError(
        400,
        formatError(item.index, id, "worktreePath or worktreesDir is required"),
      );
    }

    const collision = checkoutCollision(allJobs, {
      repoPath: job?.repoPath ?? item.input.repoPath,
      existingKey: job?.key,
      branch: job ? job.branchName : branchName(id),
      worktree: resolvedWorktree,
    });

    if (collision !== undefined) {
      throw new StateApiError(409, formatError(item.index, id, collision));
    }

    plans.push({
      index: item.index,
      id,
      action,
      job,
      input: item.input,
      worktreePath: resolvedWorktree,
      dependsOn: item.dependsOn,
    });
  }

  const graph = repoGraph(tx, repoId);

  for (const plan of plans) {
    graph.set(plan.id, plan.dependsOn);
  }

  const check = checkGraph(graph, graph.keys());

  if (!check.ok) {
    throw new StateApiError(400, check.error);
  }

  return { repoId, existing, plans };
}
