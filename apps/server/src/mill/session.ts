import {
  buildFeaturePrompt,
  buildFollowupPrompt,
  buildInteractivePrompt,
  buildRestackPrompt,
  resolvePrompt,
  resolveRepoConfig,
  stackParent,
  type PromptTarget,
} from "@openmill/core";
import {
  findJob,
  getJob,
  getRun,
  insertRun,
  latestRun,
  listDependencies,
  listJobs,
  updateJob,
  updateRun,
  type Job,
  type Run,
} from "@openmill/db";
import {
  fetchDefaultBranch,
  git,
  prepareBranchForNewThread,
  remoteBranchExists,
  samePath,
  withRepoLock,
} from "../sys/git.ts";
import type { MillContext } from "./context.ts";
import { fail, send, transition } from "./lifecycle.ts";
import { INTERACTIVE_READY_REASON } from "./threads.ts";

export const APPROVED_MESSAGE =
  "The human approved these changes. Push and post your thread replies, then stop.";

export const RESUMED_MESSAGE =
  "openmill restarted this job. Check where you left off and continue until the work is done.";

export function launch(ctx: MillContext, key: number): void {
  const job = transition(ctx, key, {
    from: ["queued"],
    to: "running",
    fields: { blockedReason: null, nextRun: null },
  });

  if (!job) {
    return;
  }

  const next = job.nextRun;
  const run = insertRun(ctx.db, {
    jobKey: key,
    provider: job.provider,
    model: job.model,
    effort: job.effort,
    kind: next?.kind ?? "feature",
    trigger: next?.trigger ?? null,
    gate: next?.gate ?? null,
    startSha: next?.startSha ?? null,
    restack: next?.restack ?? null,
    threadId: job.threadId,
  });
  const resumed = job.threadId !== null && (next === null || next.resume);
  const message = next?.message ?? (resumed ? RESUMED_MESSAGE : undefined);

  const pending = startRun(ctx, job, run, message)
    .catch((error: unknown) => {
      if (latestRun(ctx.db, key)?.id === run.id) {
        fail(ctx, key, getRun(ctx.db, run.id), (error as Error).message ?? String(error));
        ctx.schedule();
      }
    })
    .finally(() => {
      ctx.launches.delete(pending);
    });

  ctx.launches.add(pending);
}

async function startRun(
  ctx: MillContext,
  job: Job,
  run: Run,
  message: string | undefined,
): Promise<void> {
  const isCurrentRun = () =>
    getJob(ctx.db, job.key)?.state === "running" && latestRun(ctx.db, job.key)?.id === run.id;

  const readiness = await ctx.runner.ready();

  if (!isCurrentRun()) {
    return;
  }

  if (!readiness.ok) {
    throw new Error(readiness.reason);
  }

  const branches = await withRepoLock(job.repoPath, async () => {
    if (!isCurrentRun()) {
      return undefined;
    }

    if (job.baseBranch && job.prBaseBranch) {
      return { baseBranch: job.baseBranch, prBaseBranch: job.prBaseBranch };
    }

    const resolved = await branchBase(ctx, job);

    if (!isCurrentRun()) {
      return undefined;
    }

    updateJob(ctx.db, job.key, resolved);

    return resolved;
  });

  if (!branches || !isCurrentRun()) {
    return;
  }

  const text = message ?? prompt(ctx, job, run, branches.prBaseBranch);

  if (job.threadId) {
    const { runId } = await ctx.runner.send(job.threadId, text);

    if (!isCurrentRun()) {
      return;
    }

    updateRun(ctx.db, run.id, { t3RunId: runId });
  } else {
    const startBase = run.kind === "feature" ? branches.baseBranch : `origin/${job.branchName}`;

    if (run.kind !== "feature") {
      await withRepoLock(job.repoPath, () =>
        prepareBranchForNewThread(job.repoPath, job.branchName, ctx.paths.worktreesDir),
      );

      if (!isCurrentRun()) {
        return;
      }
    }

    const started = await ctx.runner.start({
      repoPath: job.repoPath,
      message: text,
      title: job.id,
      baseBranch: startBase,
      branchName: job.branchName,
      provider: run.provider ?? undefined,
      model: run.model ?? undefined,
      effort: run.effort ?? undefined,
    });

    updateRun(ctx.db, run.id, { threadId: started.threadId, t3RunId: started.runId });

    const current = getJob(ctx.db, job.key);
    const ownsJob = current !== undefined && latestRun(ctx.db, job.key)?.id === run.id;

    if (ownsJob && current.threadId === null) {
      updateJob(ctx.db, job.key, {
        threadId: started.threadId,
        threadLink: started.link,
        ...(started.worktreePath && !samePath(started.worktreePath, job.repoPath)
          ? { worktreePath: started.worktreePath }
          : {}),
      });
    }

    if (!ownsJob || current.state !== "running") {
      if (ownsJob && current.threadId === null) {
        ctx.emitChange();
      }

      return;
    }

    if (job.interactive && run.kind === "feature") {
      send(ctx, "needs_input", job.key, INTERACTIVE_READY_REASON);
    }
  }

  ctx.emitChange();
  ctx.wakeThreads();
}

function promptTarget(job: Job): PromptTarget | undefined {
  if (
    job.targetKind === "none" ||
    job.targetKind === "pr" ||
    job.targetKind === "branch" ||
    !job.targetRef
  ) {
    return undefined;
  }

  switch (job.targetKind) {
    case "file":
      return { kind: "file", path: job.targetRef };
    case "linear":
    case "jira":
    case "notion":
    case "github":
      return { kind: job.targetKind, url: job.targetRef };
    case "prompt":
      return { kind: "prompt", text: job.targetRef };
  }
}

function prompt(ctx: MillContext, job: Job, run: Run, prBaseBranch: string): string {
  const target = promptTarget(job);
  const push = run.gate === null;
  const branch = job.branchName;
  const restack = run.restack ?? job.restack;

  if (run.kind === "followup" && run.trigger && job.prUrl) {
    return buildFollowupPrompt({
      target,
      prUrl: job.prUrl,
      branch,
      threads: run.trigger.threads,
      checks: run.trigger.checks,
      push,
      instructions: resolvePrompt(ctx.config, "followup", job.repoPath).text,
    });
  }

  if (run.kind === "restack" && restack) {
    return buildRestackPrompt({
      branch,
      base: restack.base,
      cut: restack.cut,
      baseSha: restack.baseSha ?? null,
      push,
    });
  }

  if (job.interactive) {
    return buildInteractivePrompt({ target, branch, prBaseBranch });
  }

  if (!target) {
    throw new Error(`job ${job.id} has no target`);
  }

  return buildFeaturePrompt({
    target,
    branch,
    prBaseBranch,
    instructions: resolvePrompt(ctx.config, "feature", job.repoPath).text,
  });
}

// A merged parent's branch is deleted, so stack on the nearest ancestor that still has one.
export function liveStackParent(
  graph: ReadonlyMap<string, readonly string[]>,
  id: string,
  lookup: (id: string) => Job | undefined,
): Job | undefined {
  const parentOf = (childId: string) => {
    const parentId = stackParent(graph, childId);

    return parentId ? lookup(parentId) : undefined;
  };
  let parent = parentOf(id);

  while (parent?.state === "merged") {
    parent = parentOf(parent.id);
  }

  return parent;
}

async function branchBase(
  ctx: MillContext,
  job: Job,
): Promise<{ baseBranch: string; prBaseBranch: string }> {
  const parent = liveStackParent(repoGraph(ctx, job.repoPath), job.id, (id) =>
    findJob(ctx.db, job.repoPath, id),
  );

  if (parent) {
    await git(job.repoPath, ["fetch", "origin", parent.branchName]).catch(() => {});

    const baseBranch = (await remoteBranchExists(job.repoPath, parent.branchName))
      ? `origin/${parent.branchName}`
      : parent.branchName;

    return { baseBranch, prBaseBranch: parent.branchName };
  }

  const requested = job.requestedBase ?? resolveRepoConfig(ctx.config, job.repoPath).base;

  if (requested) {
    return { baseBranch: requested, prBaseBranch: requested.replace(/^origin\//, "") };
  }

  const branch = await fetchDefaultBranch(job.repoPath);

  return { baseBranch: `origin/${branch}`, prBaseBranch: branch };
}

export function graphFor(
  repoJobs: Job[],
  byKey: ReadonlyMap<number, Job>,
  edges: Array<[number, number]>,
): Map<string, string[]> {
  const graph = new Map<string, string[]>(repoJobs.map((job) => [job.id, []]));

  for (const [jobKey, dependsOnKey] of edges) {
    const job = byKey.get(jobKey);
    const dep = byKey.get(dependsOnKey);

    if (job && dep && graph.has(job.id)) {
      graph.get(job.id)?.push(dep.id);
    }
  }

  return graph;
}

export function repoGraph(ctx: MillContext, repoPath: string): Map<string, string[]> {
  const jobs = listJobs(ctx.db);

  return graphFor(
    jobs.filter((job) => job.repoPath === repoPath),
    new Map(jobs.map((job) => [job.key, job])),
    listDependencies(ctx.db),
  );
}
