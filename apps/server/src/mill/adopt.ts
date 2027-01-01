import {
  parseAdoptTarget,
  parseGitRemote,
  resolveRepoConfig,
  sameRepository,
  validateJobId,
  type AdoptRequest,
  type AdoptResult,
  type Config,
  type PrRef,
} from "@openmill/core";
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
import { resolveRunnerSettings } from "./runner-settings.ts";

export async function adoptJob(
  ctx: MillDeps,
  request: AdoptRequest,
  config: Config,
): Promise<AdoptResult> {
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
  const { branch, pr, defaultBranch } = await resolveBranchOrPr(ctx, repoPath, target);
  const configuredBase = !pr ? (request.base ?? repoConfig.base) : undefined;
  const result = await ctx.state.client().jobs.adopt({
    repoId,
    repoPath,
    workerId: ctx.workerId,
    workerName: resolveWorkerName(config),
    branch,
    ...(requestedId !== undefined ? { id: requestedId } : {}),
    dependsOn: request.dependsOn,
    ...(request.base !== undefined ? { base: request.base } : {}),
    ...(configuredBase !== undefined ? { baseBranch: configuredBase } : {}),
    ...(defaultBranch !== undefined ? { defaultBranch } : {}),
    worktreesDir: ctx.paths.worktreesDir,
    runner: settings.value.runner,
    agent: settings.value.agent,
    model: settings.value.model,
    effort: settings.value.effort,
    rexSessionId: rexSessionId ?? null,
    ...(pr
      ? {
          pr: {
            number: pr.number,
            url: pr.url,
            title: pr.title,
            baseRefName: pr.baseRefName,
          },
        }
      : {}),
  });

  await ctx.state.refresh();
  ctx.onSchedule();

  return result;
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
