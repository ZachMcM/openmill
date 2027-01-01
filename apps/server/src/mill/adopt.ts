import {
  FINISHED_STATES,
  checkGraph,
  cleanPrTitle,
  deriveBranchId,
  fallbackIdPrefix,
  nextAvailableId,
  parseAdoptTarget,
  parseGitRemote,
  resolveRepoConfig,
  sameRepository,
  validateJobId,
  worktreePath,
  type AdoptRequest,
  type AdoptResult,
  type Config,
  type JobState,
  type PrRef,
} from "@openmill/core";
import { insertJob, listJobs, setDependencies, type Job } from "@openmill/db";
import type { ViewedPr } from "../github/client.ts";
import { ApiError } from "../http/validate.ts";
import { resolveWorkerName } from "../sys/config-store.ts";
import { errorDetail } from "../sys/exec.ts";
import {
  branchExists,
  currentBranch,
  fetchDefaultBranch,
  gitRoot,
  remoteBranchExists,
  remoteOriginUrl,
  resolveRepoId,
  withRepoLock,
} from "../sys/git.ts";
import type { MillDeps } from "./context.ts";
import { randomFallbackId } from "./job-id.ts";
import { resolveRunnerSettings } from "./runner-settings.ts";
import { liveStackParent, repoGraph } from "./session.ts";

export async function adoptJob(
  ctx: MillDeps,
  request: AdoptRequest,
  config: Config,
): Promise<AdoptResult> {
  const { db, paths } = ctx;
  const requestedId = validateOptionalId(request.id);
  const repoPath = await resolveMainRepo(request.repo);
  const repoId = await resolveRepoId(repoPath);
  const repoConfig = resolveRepoConfig(config, repoPath);
  const settings = resolveRunnerSettings(ctx.runners, repoConfig, [request]);

  if (!settings.ok) {
    throw new ApiError(400, settings.error);
  }

  const runner = ctx.runners[settings.value.runner];
  const rexSessionId =
    settings.value.runner === "rex" ? await runner?.callerSessionId?.(request.rexBlock) : null;
  const target = await resolveTarget(request.repo, request.target);
  const resolved = await resolveBranchOrPr(ctx, repoPath, target);
  const { branch, pr, defaultBranch } = resolved;
  const workerName = resolveWorkerName(config);
  const created = db.transaction((tx) => {
    const allJobs = listJobs(tx);
    const existing = allJobs.filter((job) => job.repoId === repoId);
    const sameCheckout = allJobs.filter(
      (job) => job.repoId === repoId || job.repoPath === repoPath,
    );

    assertNotAlreadyTracked(sameCheckout, branch, pr);

    const byId = new Map(existing.map((job) => [job.id, job]));
    const id = resolveAdoptedId(requestedId, branch, pr, sameCheckout);
    const candidateWorktree = worktreePath(paths, repoPath, id);
    const worktreeOwner = allJobs.find((job) => job.worktreePath === candidateWorktree);

    if (worktreeOwner) {
      throw new ApiError(
        409,
        `worktree ${candidateWorktree} is already used by job ${worktreeOwner.id} (${worktreeOwner.state})`,
      );
    }

    const dependsOn = resolveDependencies(request.dependsOn, existing, pr);
    const graph = repoGraph(tx, repoId);

    graph.set(id, dependsOn);

    const check = checkGraph(graph, graph.keys());

    if (!check.ok) {
      throw new ApiError(400, check.error);
    }

    const dependsOnKeys = dependsOn.map((depId) => {
      const depKey = byId.get(depId)?.key;

      if (depKey === undefined) {
        throw new ApiError(400, `${id} depends on unknown job ${depId}`);
      }

      return depKey;
    });
    const parent = liveStackParent(graph, id, (depId) => byId.get(depId));
    const { baseBranch, prBaseBranch } = resolveBases({
      config,
      repoPath,
      pr,
      parent,
      requestedBase: request.base,
      defaultBranch,
    });
    const state: JobState = pr ? "done" : "needs_input";
    const blockedReason = pr ? null : `waiting for an open PR on ${branch}`;
    const row = insertJob(tx, {
      id,
      repoId,
      repoPath,
      targetKind: pr ? "pr" : "branch",
      targetRef: pr ? pr.url : branch,
      interactive: false,
      baseBranch,
      prBaseBranch,
      requestedBase: request.base ?? null,
      branchName: branch,
      worktreePath: candidateWorktree,
      workerId: ctx.workerId,
      workerName,
      ...settings.value,
      rexSessionId,
      state,
      blockedReason,
      prUrl: pr?.url ?? null,
      prTitle: pr ? cleanPrTitle(pr.title) : null,
    });

    setDependencies(tx, row.key, dependsOnKeys);

    return { id, state, prBaseBranch, dependsOn };
  });

  ctx.onSchedule();

  return {
    id: created.id,
    state: created.state,
    runner: settings.value.runner,
    agent: settings.value.agent,
    branch,
    prBaseBranch: created.prBaseBranch,
    prUrl: pr?.url ?? null,
    dependsOn: created.dependsOn,
  };
}

function validateOptionalId(raw: string | undefined): string | undefined {
  if (raw === undefined) {
    return undefined;
  }

  const valid = validateJobId(raw);

  if (!valid.ok) {
    throw new ApiError(400, valid.error);
  }

  return valid.value;
}

async function resolveMainRepo(dir: string): Promise<string> {
  try {
    return await gitRoot(dir);
  } catch {
    throw new ApiError(400, `${dir} is not inside a git repository; pass --repo`);
  }
}

async function resolveTarget(dir: string, raw: string | undefined) {
  if (raw !== undefined) {
    const parsed = parseAdoptTarget(raw);

    if (!parsed.ok) {
      throw new ApiError(400, parsed.error);
    }

    return parsed.value;
  }

  const branch = await currentBranch(dir);

  if (!branch) {
    throw new ApiError(400, "HEAD is detached; pass a GitHub PR URL, PR number, or branch name");
  }

  return { kind: "branch" as const, name: branch };
}

async function assertMatchingOrigin(repoPath: string, prUrl: string, ref: PrRef): Promise<void> {
  const origin = await remoteOriginUrl(repoPath);
  const remote = origin ? parseGitRemote(origin) : undefined;

  if (remote && !sameRepository(remote, ref)) {
    throw new ApiError(
      400,
      `PR ${prUrl} belongs to ${ref.owner}/${ref.name}, not ${remote.owner}/${remote.name} (pass --repo to target another repository)`,
    );
  }
}

function assertAdoptablePr(pr: ViewedPr): void {
  if (pr.state !== "OPEN") {
    throw new ApiError(
      409,
      `PR #${pr.number} is ${pr.state.toLowerCase()}; only open PRs can be adopted`,
    );
  }

  if (pr.isCrossRepository) {
    throw new ApiError(400, `PR #${pr.number} is from a fork; only same-repo PRs can be adopted`);
  }
}

async function viewPr(ctx: MillDeps, repoPath: string, ref: string): Promise<ViewedPr> {
  try {
    return await ctx.github.viewPr(repoPath, ref);
  } catch (error) {
    throw new ApiError(404, `could not load PR ${ref}: ${errorDetail(error)}`);
  }
}

async function resolveBranchOrPr(
  ctx: MillDeps,
  repoPath: string,
  target: Awaited<ReturnType<typeof resolveTarget>>,
): Promise<{ branch: string; pr: ViewedPr | undefined; defaultBranch: string | undefined }> {
  if (target.kind !== "branch") {
    if (target.kind === "pr_url") {
      await assertMatchingOrigin(repoPath, target.url, target.ref);
    }

    const ref = target.kind === "pr_url" ? target.url : String(target.number);
    const pr = await viewPr(ctx, repoPath, ref);

    assertAdoptablePr(pr);

    return { branch: pr.headRefName, pr, defaultBranch: undefined };
  }

  const openPr = await ctx.github.findOpenPr(repoPath, target.name).catch((error: unknown) => {
    throw new ApiError(
      400,
      `could not query GitHub for branch ${target.name}: ${errorDetail(error)}`,
    );
  });

  if (openPr) {
    assertAdoptablePr(openPr);

    return { branch: openPr.headRefName, pr: openPr, defaultBranch: undefined };
  }

  const defaultBranch = await withRepoLock(repoPath, () => fetchDefaultBranch(repoPath)).catch(
    () => undefined,
  );

  if (defaultBranch && target.name === defaultBranch) {
    throw new ApiError(400, `cannot adopt the default branch ${JSON.stringify(defaultBranch)}`);
  }

  const exists =
    (await branchExists(repoPath, target.name)) ||
    (await remoteBranchExists(repoPath, target.name));

  if (!exists) {
    throw new ApiError(
      404,
      `branch ${JSON.stringify(target.name)} was not found locally or on origin, and has no open PR`,
    );
  }

  return { branch: target.name, pr: undefined, defaultBranch };
}

function assertNotAlreadyTracked(existing: Job[], branch: string, pr: ViewedPr | undefined): void {
  if (pr) {
    const byPr = existing.find((job) => job.prUrl === pr.url && job.state !== "cancelled");

    if (byPr) {
      throw new ApiError(
        409,
        `PR #${pr.number} is already tracked by job ${byPr.id} (${byPr.state})`,
      );
    }
  }

  const byBranch = existing.find(
    (job) => job.branchName === branch && !FINISHED_STATES.includes(job.state as JobState),
  );

  if (byBranch) {
    throw new ApiError(
      409,
      `branch ${JSON.stringify(branch)} is already tracked by job ${byBranch.id} (${byBranch.state})`,
    );
  }
}

function resolveAdoptedId(
  requestedId: string | undefined,
  branch: string,
  pr: ViewedPr | undefined,
  sameCheckout: readonly Job[],
): string {
  if (requestedId !== undefined) {
    const clash = sameCheckout.find((job) => job.id === requestedId);

    if (clash) {
      throw new ApiError(409, `job ${requestedId} already exists (${clash.state})`);
    }

    return requestedId;
  }

  const taken = new Set(sameCheckout.map((job) => job.id));
  const base = deriveBranchId(branch, pr?.number);

  if (base !== undefined) {
    return nextAvailableId(base, taken);
  }

  return randomFallbackId(fallbackIdPrefix("branch"), taken);
}

function resolveDependencies(
  requestedDeps: readonly string[],
  existing: Job[],
  pr: ViewedPr | undefined,
): string[] {
  const explicit = [...new Set(requestedDeps)];

  if (explicit.length > 0 || !pr) {
    return explicit;
  }

  const inferred = existing.find(
    (job) => job.branchName === pr.baseRefName && !FINISHED_STATES.includes(job.state as JobState),
  );

  return inferred ? [inferred.id] : [];
}

function resolveBases({
  config,
  repoPath,
  pr,
  parent,
  requestedBase,
  defaultBranch,
}: {
  config: Config;
  repoPath: string;
  pr: ViewedPr | undefined;
  parent: Job | undefined;
  requestedBase: string | undefined;
  defaultBranch: string | undefined;
}): { baseBranch: string; prBaseBranch: string } {
  if (pr) {
    if (parent && pr.baseRefName !== parent.branchName) {
      throw new ApiError(
        400,
        `PR #${pr.number} targets ${JSON.stringify(pr.baseRefName)}, not dependency ${parent.id}'s branch ${JSON.stringify(parent.branchName)}`,
      );
    }

    if (requestedBase !== undefined) {
      const normalized = requestedBase.replace(/^origin\//, "");

      if (pr.baseRefName !== normalized) {
        throw new ApiError(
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

  const configured = requestedBase ?? resolveRepoConfig(config, repoPath).base;

  if (configured) {
    return { baseBranch: configured, prBaseBranch: configured.replace(/^origin\//, "") };
  }

  if (!defaultBranch) {
    throw new ApiError(400, "could not find the default branch of origin; pass --base");
  }

  return { baseBranch: `origin/${defaultBranch}`, prBaseBranch: defaultBranch };
}
