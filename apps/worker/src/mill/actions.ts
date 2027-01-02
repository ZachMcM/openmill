import {
  HAND_OFF_STATES,
  REQUEUEABLE_STATES,
  RUNNER_LABELS,
  runnerManagesWorktree,
  DEFAULT_CONFIG,
  resolveRepoConfig,
  type CancelResult,
  type Config,
  type HandoffRequest,
  type HandoffResult,
  type JobDetail,
  type JobList,
  type JobListQuery,
  type JobSelector,
  type PruneRequest,
  type PruneResult,
  type RequeueResult,
  type StateJob,
  type StateJobListQuery,
  type StateJobQuery,
} from "@openmill/core";
import { ApiError } from "../http/errors.ts";
import { runnerFor } from "../runner/types.ts";
import { gitRoot, resolveRepoId } from "../sys/git.ts";
import type { PendingActionHandler } from "../worker/pending-actions.ts";
import { sessionRef, type MillDeps } from "./context.ts";
import { rerunWith } from "./handoff.ts";
import { findPr, sessionGone } from "./lifecycle.ts";
import { adoptPr } from "./pr-events.ts";
import { saveReplacement } from "./session-attachment.ts";

export async function resolveStrictRepo(
  repo: string | undefined,
): Promise<{ repoId: string; repoPath: string } | undefined> {
  if (repo === undefined) {
    return undefined;
  }

  const repoPath = await gitRoot(repo).catch(() => {
    throw new ApiError(400, `${repo} is not a git repository`);
  });

  return { repoId: await resolveRepoId(repoPath), repoPath };
}

export async function resolveSelectorQuery(
  selector?: JobSelector,
): Promise<StateJobQuery | undefined> {
  if (selector === undefined) {
    return undefined;
  }

  if (typeof selector !== "string" && selector.repoId !== undefined) {
    return { repoId: selector.repoId, exact: "true" };
  }

  const repo = typeof selector === "string" ? selector : selector.repo;

  if (repo === undefined) {
    return undefined;
  }

  const repoPath = await gitRoot(repo).catch(() => undefined);

  if (repoPath !== undefined) {
    return { repoId: await resolveRepoId(repoPath), repoPath };
  }

  return { repoId: repo };
}

export async function toStateListQuery({
  since,
  state,
  repo,
  all,
}: JobListQuery): Promise<StateJobListQuery> {
  const resolved = await resolveStrictRepo(repo);

  return {
    ...(since !== undefined ? { since } : {}),
    ...(state !== undefined ? { state } : {}),
    ...(resolved !== undefined ? { repoId: resolved.repoId, repoPath: resolved.repoPath } : {}),
    ...(all !== undefined ? { all } : {}),
  };
}

export async function listJobsView(ctx: MillDeps, query: JobListQuery): Promise<JobList> {
  return ctx.state.client().jobs.list(await toStateListQuery(query));
}

export async function showJobById(
  ctx: MillDeps,
  id: string,
  selector?: JobSelector,
): Promise<JobDetail> {
  return ctx.state.client().jobs.get(id, await resolveSelectorQuery(selector));
}

export async function cancelJobById(
  ctx: MillDeps,
  pendingActions: PendingActionHandler,
  id: string,
  selector?: JobSelector,
): Promise<CancelResult> {
  const query = await resolveSelectorQuery(selector);
  const detail = await ctx.state.client().jobs.get(id, query);
  const localMatch = findOwnedMatch(ctx, detail.id, detail.repoId);
  const result = await ctx.state.client().jobs.cancel(detail.id, {
    repoId: detail.repoId,
    exact: "true",
  });

  await ctx.state.refresh();

  if (result.workerId === ctx.workerId && result.pendingInterrupt) {
    const target = localMatch ?? findOwnedMatch(ctx, detail.id, detail.repoId);

    if (target) {
      return pendingActions.handleCancel(target.key);
    }
  }

  ctx.onSchedule();

  const stillRunning = result.pendingInterrupt && !result.workerOnline;
  const offlineWorker =
    stillRunning && result.workerId !== null && result.workerId !== ctx.workerId
      ? (result.workerName ?? result.workerId)
      : undefined;

  return {
    state: result.state,
    interrupted: false,
    stillRunning,
    offlineWorker,
  };
}

export async function requeueJobById(
  ctx: MillDeps,
  id: string,
  selector: JobSelector | undefined,
  config: Config,
): Promise<RequeueResult> {
  const query = await resolveSelectorQuery(selector);
  // Resolve through the state server first so missing or ambiguous multi-repo IDs fail cleanly.
  const detail = await ctx.state.client().jobs.get(id, query);
  const exactSelector: StateJobQuery = { repoId: detail.repoId, exact: "true" };
  const owned =
    detail.workerId === ctx.workerId ? findOwnedMatch(ctx, detail.id, detail.repoId) : undefined;

  if (owned) {
    if (awaitsHandOff(owned)) {
      const moved = (await detectHandFinished(ctx, [owned])).has(owned.key);
      const current = ctx.state.getJob(owned.key);

      // Finding the PR of a job that asked a question leaves it in needs_input so requeue below
      // clears the question and transitions it to done.
      if (moved && current && current.state !== "needs_input") {
        if (current.pendingInputReason !== null) {
          await ctx.state.patchJob(owned.key, { pendingInputReason: null });
        }

        ctx.onSchedule();

        return { state: current.state };
      }
    }

    const current = ctx.state.getJob(owned.key);

    if (
      current?.state === "needs_input" &&
      canReopenNeedsInput(current) &&
      (await sessionGone(ctx, current))
    ) {
      // The agent taking over never read its prompt, so reopening its session would leave it idle.
      if (current.takeover) {
        await rerunWith(ctx, current, {}, config);

        return { state: "queued" };
      }

      return reopenNeedsInput(ctx, current, config);
    }
  }

  const { state } = await ctx.state.client().jobs.requeue(detail.id, exactSelector);

  await ctx.state.refresh();
  ctx.onSchedule();

  return { state };
}

// For commands that only work on the machine that runs the job.
export async function resolveOwnedJob(
  ctx: MillDeps,
  id: string,
  selector: JobSelector | undefined,
  command: string,
): Promise<StateJob> {
  const detail = await showJobById(ctx, id, selector);

  if (detail.workerId !== ctx.workerId) {
    throw new ApiError(
      409,
      `${detail.id} belongs to worker ${detail.workerName ?? detail.workerId ?? "another worker"}; run ${command} on that worker`,
    );
  }

  await ctx.state.refresh();

  const job = findOwnedMatch(ctx, detail.id, detail.repoId);

  if (!job) {
    throw new ApiError(404, `no job with id ${detail.id}`);
  }

  return job;
}

export async function handoffJobById(
  ctx: MillDeps,
  id: string,
  request: HandoffRequest,
  selector?: JobSelector,
  config: Config = DEFAULT_CONFIG,
): Promise<HandoffResult> {
  const job = await resolveOwnedJob(ctx, id, selector, "handoff");
  const moved = (await detectHandFinished(ctx, [job])).has(job.key);
  const current = ctx.state.getJob(job.key);

  if (moved) {
    ctx.onSchedule();
  }

  if (!current || !REQUEUEABLE_STATES.includes(current.state)) {
    throw new ApiError(
      409,
      moved
        ? `openmill found the PR of ${job.id}, so it's ${current?.state} now and has nothing to hand off`
        : `${job.id} is ${current?.state}; only failed and needs_input jobs can be handed off`,
    );
  }

  if (
    (request.runner ?? current.runner) === current.runner &&
    (request.agent === undefined || request.agent === current.agent) &&
    request.model === undefined &&
    request.effort === undefined
  ) {
    throw new ApiError(
      409,
      `${job.id} already uses ${current.agent ?? current.runner}; name another agent, pass --model or --effort, or run openmill requeue ${job.id}`,
    );
  }

  return rerunWith(ctx, current, request, config);
}

function canReopenNeedsInput(
  job: StateJob | undefined,
  threadId?: string,
): job is StateJob & { threadId: string } {
  return (
    job !== undefined &&
    job.state === "needs_input" &&
    job.threadId !== null &&
    (threadId === undefined || job.threadId === threadId) &&
    (job.prUrl === null || job.pendingInputReason !== null)
  );
}

function needsInputReplyError(job: StateJob): ApiError {
  const where = job.sessionLabel ?? `openmill show ${job.id}`;

  return new ApiError(
    409,
    `${job.id} is waiting for an answer; reply in its ${RUNNER_LABELS[job.runner]} session (${where})`,
  );
}

async function reopenNeedsInput(
  ctx: MillDeps,
  requested: StateJob,
  config: Config,
): Promise<RequeueResult> {
  const runner = runnerFor(ctx.runners, requested);

  if (!runner.reopen) {
    throw new ApiError(
      409,
      `${requested.id}'s session is closed and ${RUNNER_LABELS[requested.runner]} can't reopen it; add its target again with --id ${requested.id} --force to start over`,
    );
  }

  return ctx.launches.track(requested.key, async () => {
    const job = ctx.state.getJob(requested.key);

    if (!canReopenNeedsInput(job)) {
      throw new ApiError(409, `${requested.id} changed while reopening its session; try again`);
    }

    const threadId = job.threadId;
    const replacement = await runner.reopen!({
      ...sessionRef(job, threadId, ctx.state.latestRun(job.key)),
      worktreeSetup: runnerManagesWorktree(job.runner)
        ? undefined
        : resolveRepoConfig(config, job.repoPath).worktree_setup,
      isCurrent: () => canReopenNeedsInput(ctx.state.getJob(job.key), threadId),
    });

    if (!replacement) {
      throw new ApiError(409, `${job.id} changed while reopening its session; try again`);
    }

    if (!replacement.threadId) {
      throw needsInputReplyError(job);
    }

    await saveReplacement(ctx, job.key, threadId, replacement);

    const run = ctx.state.latestRun(job.key);

    // Otherwise the status a reopened agent starts with would look like a new turn.
    if (run) {
      await ctx.state.patchRun(run.id, { statusAt: Date.now() });
    }

    ctx.onSchedule();

    return {
      state: "needs_input",
      reopened: true,
      sessionLabel: ctx.state.getJob(job.key)?.sessionLabel ?? null,
    };
  });
}

export async function pruneJobsAction(
  ctx: MillDeps,
  pendingActions: PendingActionHandler,
  { states, before, repo, dryRun }: PruneRequest,
): Promise<PruneResult> {
  const resolved = await resolveStrictRepo(repo);
  const response = await ctx.state.client().jobs.prune({
    ...(states !== undefined ? { states } : {}),
    ...(before !== undefined ? { before } : {}),
    ...(resolved !== undefined ? { repoId: resolved.repoId } : {}),
    dryRun,
  });

  if (dryRun) {
    return {
      pruned: response.pruned.map(({ id, repo: jobRepo, state }) => ({ id, repo: jobRepo, state })),
      pending: [],
      held: response.held.map(({ id, repo: jobRepo, state, dependents }) => ({
        id,
        repo: jobRepo,
        state,
        dependents,
      })),
      keptWorktrees: response.keptWorktrees,
    };
  }

  await ctx.state.refresh();

  const pruned = response.pruned.map(({ id, repo: jobRepo, state }) => ({
    id,
    repo: jobRepo,
    state,
  }));
  const pending: PruneResult["pending"] = [];
  const keptWorktrees = [...response.keptWorktrees];

  for (const job of response.pendingCleanup) {
    if (job.workerId !== ctx.workerId) {
      pending.push({
        id: job.id,
        repo: job.repo,
        state: job.state,
        worker: job.workerName ?? job.workerId ?? "another worker",
      });
      continue;
    }

    const outcome = await pendingActions.handlePrune(job.key);

    if (outcome.deleted) {
      pruned.push({ id: job.id, repo: job.repo, state: job.state });
    }

    if (outcome.kept) {
      keptWorktrees.push(outcome.kept);
    }
  }

  ctx.onSchedule();

  return {
    pruned,
    pending,
    held: response.held.map(({ id, repo: jobRepo, state, dependents }) => ({
      id,
      repo: jobRepo,
      state,
      dependents,
    })),
    keptWorktrees,
  };
}

export function awaitsHandOff(job: StateJob): boolean {
  return job.prUrl === null && HAND_OFF_STATES.includes(job.state);
}

export async function detectHandFinished(ctx: MillDeps, jobs: StateJob[]): Promise<Set<number>> {
  const candidates = jobs.filter(awaitsHandOff);
  const found = await Promise.all(candidates.map((job) => findPr(ctx, job)));
  const moved = new Set<number>();

  for (const [index, job] of candidates.entries()) {
    const pr = found[index];
    const current = ctx.state.getJob(job.key);

    if (
      pr &&
      current &&
      HAND_OFF_STATES.includes(current.state) &&
      (await adoptPr(ctx, current, pr))
    ) {
      moved.add(job.key);
    }
  }

  return moved;
}

function findOwnedMatch(ctx: MillDeps, id: string, repoId?: string): StateJob | undefined {
  const matches = ctx.state.ownedJobs().filter((job) => job.id === id);

  if (matches.length === 1 && (repoId === undefined || matches[0]!.repoId === repoId)) {
    return matches[0];
  }

  return repoId !== undefined ? matches.find((job) => job.repoId === repoId) : undefined;
}
