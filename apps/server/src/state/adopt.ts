import {
  FINISHED_STATES,
  checkGraph,
  cleanPrTitle,
  deriveBranchId,
  fallbackIdPrefix,
  nextAvailableId,
  validateJobId,
  worktreePathForDir,
  type AdoptResult,
  type JobState,
  type StateAdoptRequest,
  type StateAdoptedPr,
} from "@openmill/core";
import { insertJob, listJobs, setDependencies, type Db, type Job } from "@openmill/db";
import { StateApiError } from "./errors.ts";
import { liveStackParent, recomputeRepoWaiting, repoGraph } from "./graph.ts";
import { randomFallbackId } from "./job-id.ts";

export function adoptStateJob(db: Db, request: StateAdoptRequest): AdoptResult {
  const requestedId = validateOptionalId(request.id);
  const requestedDeps = validateDeps(request.dependsOn ?? []);

  return db.transaction((tx) => {
    const allJobs = listJobs(tx);
    const existing = allJobs.filter((job) => job.repoId === request.repoId);
    const sameCheckout = allJobs.filter(
      (job) => job.repoId === request.repoId || job.repoPath === request.repoPath,
    );

    assertNotAlreadyTracked(sameCheckout, request.branch, request.pr);

    const byId = new Map(existing.map((job) => [job.id, job]));
    const sameCheckoutById = new Map(sameCheckout.map((job) => [job.id, job]));
    const id = resolveAdoptedId(requestedId, request.branch, request.pr, sameCheckoutById);
    const dependsOn = resolveAdoptedDependencies(requestedDeps, existing, request.pr);
    const graph = repoGraph(tx, request.repoId);

    graph.set(id, dependsOn);

    const check = checkGraph(graph, graph.keys());

    if (!check.ok) {
      throw new StateApiError(400, check.error);
    }

    const dependsOnKeys = dependsOn.map((depId) => {
      const depKey = byId.get(depId)?.key;

      if (depKey === undefined) {
        throw new StateApiError(400, `${id} depends on unknown job ${depId}`);
      }

      return depKey;
    });
    const parent = liveStackParent(graph, id, (depId) => byId.get(depId));
    const { baseBranch, prBaseBranch } = resolveAdoptedBases(request, parent);
    const resolvedWorktree =
      request.worktreePath ??
      (request.worktreesDir !== undefined
        ? worktreePathForDir(request.worktreesDir, request.repoPath, id)
        : undefined);

    if (!resolvedWorktree) {
      throw new StateApiError(400, "worktreePath or worktreesDir is required");
    }

    const worktreeOwner = allJobs.find((job) => job.worktreePath === resolvedWorktree);

    if (worktreeOwner) {
      throw new StateApiError(
        409,
        `worktree ${resolvedWorktree} is already used by job ${worktreeOwner.id} (${worktreeOwner.state})`,
      );
    }

    const state: JobState = request.pr ? "done" : "needs_input";
    const blockedReason = request.pr ? null : `waiting for an open PR on ${request.branch}`;
    const row = insertJob(tx, {
      id,
      repoId: request.repoId,
      repoPath: request.repoPath,
      targetKind: request.pr ? "pr" : "branch",
      targetRef: request.pr ? request.pr.url : request.branch,
      interactive: false,
      baseBranch,
      prBaseBranch,
      requestedBase: request.base ?? null,
      branchName: request.branch,
      worktreePath: resolvedWorktree,
      workerId: request.workerId,
      workerName: request.workerName,
      runner: request.runner,
      agent: request.agent ?? null,
      model: request.model ?? null,
      effort: request.effort ?? null,
      rexSessionId: request.rexSessionId ?? null,
      state,
      blockedReason,
      prUrl: request.pr?.url ?? null,
      prTitle: request.pr ? cleanPrTitle(request.pr.title) : null,
    });

    setDependencies(tx, row.key, dependsOnKeys);
    recomputeRepoWaiting(tx, request.repoId);

    return {
      id,
      state,
      runner: request.runner,
      agent: request.agent ?? null,
      branch: request.branch,
      prBaseBranch,
      prUrl: request.pr?.url ?? null,
      dependsOn,
    };
  });
}

function validateOptionalId(raw: string | undefined): string | undefined {
  if (raw === undefined) {
    return undefined;
  }

  const valid = validateJobId(raw);

  if (!valid.ok) {
    throw new StateApiError(400, valid.error);
  }

  return valid.value;
}

function validateDeps(rawDeps: readonly string[]): string[] {
  const deps = new Set<string>();

  for (const raw of rawDeps) {
    const valid = validateJobId(raw);

    if (!valid.ok) {
      throw new StateApiError(400, `invalid dependency: ${valid.error}`);
    }

    deps.add(valid.value);
  }

  return [...deps];
}

function assertNotAlreadyTracked(
  existing: readonly Job[],
  branch: string,
  pr: StateAdoptedPr | undefined,
): void {
  if (pr) {
    const byPr = existing.find((job) => job.prUrl === pr.url && job.state !== "cancelled");

    if (byPr) {
      throw new StateApiError(
        409,
        `PR #${pr.number} is already tracked by job ${byPr.id} (${byPr.state})`,
      );
    }
  }

  const byBranch = existing.find(
    (job) => job.branchName === branch && !FINISHED_STATES.includes(job.state as JobState),
  );

  if (byBranch) {
    throw new StateApiError(
      409,
      `branch ${JSON.stringify(branch)} is already tracked by job ${byBranch.id} (${byBranch.state})`,
    );
  }
}

function resolveAdoptedId(
  requestedId: string | undefined,
  branch: string,
  pr: StateAdoptedPr | undefined,
  byId: ReadonlyMap<string, Job>,
): string {
  if (requestedId !== undefined) {
    const clash = byId.get(requestedId);

    if (clash) {
      throw new StateApiError(409, `job ${requestedId} already exists (${clash.state})`);
    }

    return requestedId;
  }

  const taken = new Set(byId.keys());
  const base = deriveBranchId(branch, pr?.number);

  if (base !== undefined) {
    return nextAvailableId(base, taken);
  }

  return randomFallbackId(fallbackIdPrefix("branch"), taken);
}

function resolveAdoptedDependencies(
  requestedDeps: readonly string[],
  existing: readonly Job[],
  pr: StateAdoptedPr | undefined,
): string[] {
  if (requestedDeps.length > 0 || !pr) {
    return [...requestedDeps];
  }

  const inferred = existing.find(
    (job) => job.branchName === pr.baseRefName && !FINISHED_STATES.includes(job.state as JobState),
  );

  return inferred ? [inferred.id] : [];
}

function resolveAdoptedBases(
  request: StateAdoptRequest,
  parent: Job | undefined,
): { baseBranch: string; prBaseBranch: string } {
  const { pr } = request;

  if (pr) {
    if (parent && pr.baseRefName !== parent.branchName) {
      throw new StateApiError(
        400,
        `PR #${pr.number} targets ${JSON.stringify(pr.baseRefName)}, not dependency ${parent.id}'s branch ${JSON.stringify(parent.branchName)}`,
      );
    }

    if (request.base !== undefined) {
      const normalized = request.base.replace(/^origin\//, "");

      if (pr.baseRefName !== normalized) {
        throw new StateApiError(
          400,
          `PR #${pr.number} targets ${JSON.stringify(pr.baseRefName)}, not ${JSON.stringify(normalized)}`,
        );
      }
    }

    return { baseBranch: `origin/${pr.baseRefName}`, prBaseBranch: pr.baseRefName };
  }

  if (parent) {
    return { baseBranch: `origin/${parent.branchName}`, prBaseBranch: parent.branchName };
  }

  if (request.baseBranch && request.prBaseBranch) {
    return { baseBranch: request.baseBranch, prBaseBranch: request.prBaseBranch };
  }

  const configured = request.base ?? request.baseBranch;

  if (configured) {
    return {
      baseBranch: configured,
      prBaseBranch: request.prBaseBranch ?? configured.replace(/^origin\//, ""),
    };
  }

  if (request.defaultBranch) {
    return { baseBranch: `origin/${request.defaultBranch}`, prBaseBranch: request.defaultBranch };
  }

  throw new StateApiError(400, "could not find the default branch of origin; pass --base");
}
