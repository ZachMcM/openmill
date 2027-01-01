import {
  FINISHED_STATES,
  HAND_OFF_STATES,
  REQUEUEABLE_STATES,
  RUNNER_LABELS,
  canTransition,
  filterJobs,
  resolveRepoConfig,
  treeParent,
  type CancelResult,
  type Config,
  type HandoffRequest,
  type HandoffResult,
  type JobDetail,
  type JobList,
  type JobListQuery,
  type JobSelector,
  type JobState,
  type JobSummary,
  type RequeueResult,
  type RunSummary,
} from "@openmill/core";
import {
  findJobsById,
  getJob,
  latestRun,
  latestRuns,
  listDependencies,
  listJobs,
  listRuns,
  updateJob,
  updateRun,
  type Job,
  type Queryable,
  type Run,
} from "@openmill/db";
import { ApiError } from "../http/validate.ts";
import { liveSession, runnerFor } from "../runner/types.ts";
import { gitRoot, resolveRepoId } from "../sys/git.ts";
import { sessionRef, type MillDeps } from "./context.ts";
import { rerunWith, resumedRun, supportedRunner } from "./handoff.ts";
import { endRun, findPr, sessionGone, stopReason, transition } from "./lifecycle.ts";
import { adoptPr } from "./pr-events.ts";
import { graphFor, saveReplacement } from "./session.ts";
import { busy } from "./turns.ts";

export async function listJobsView(
  db: Queryable,
  { since, state, repo, all }: JobListQuery,
): Promise<JobList> {
  const root = repo
    ? await gitRoot(repo).catch(() => {
        throw new ApiError(400, `${repo} is not a git repository`);
      })
    : undefined;
  const repoId = root === undefined ? undefined : await resolveRepoId(root);
  const allJobs = listJobs(db);
  const { jobs, hidden } = filterJobs(allJobs, {
    since: since === undefined ? undefined : new Date(since),
    states: state === undefined ? undefined : [state].flat(),
    repo: repoId,
    repoPath: root,
    all: all === "true",
  });
  const runs = latestRuns(
    db,
    jobs.map((job) => job.key),
  );

  const links = jobLinks(allJobs, listDependencies(db), jobs);

  return {
    jobs: jobs.map((job) => summary(job, runs.get(job.key), links.get(job.key))),
    hidden,
  };
}

type JobLinks = Pick<JobSummary, "dependsOn" | "parentId">;

function jobLinks(
  allJobs: Job[],
  edges: Array<[number, number]>,
  listed: Job[],
): Map<number, JobLinks> {
  const listedKeys = new Set(listed.map((job) => job.key));
  const links = new Map<number, JobLinks>();

  for (const jobs of Map.groupBy(allJobs, (job) => job.repoId).values()) {
    const graph = graphFor(jobs, edges);
    const passedOver = new Set(
      jobs
        .filter(
          (job) => !listedKeys.has(job.key) && FINISHED_STATES.includes(job.state as JobState),
        )
        .map((job) => job.id),
    );

    for (const { key, id } of jobs) {
      links.set(key, {
        dependsOn: graph.get(id) ?? [],
        parentId: treeParent(graph, id, passedOver),
      });
    }
  }

  return links;
}

export async function resolveJob(db: Queryable, id: string, selector?: JobSelector): Promise<Job> {
  const repo = typeof selector === "string" ? selector : selector?.repo;
  const exactRepoId = typeof selector === "string" ? undefined : selector?.repoId;
  const matches = findJobsById(db, id);

  if (matches.length === 0) {
    throw new ApiError(404, `no job with id ${id}`);
  }

  if (exactRepoId !== undefined) {
    const match = matches.find((job) => job.repoId === exactRepoId);

    if (!match) {
      throw new ApiError(404, `no job with id ${id} in ${exactRepoId}`);
    }

    return match;
  }

  if (matches.length === 1) {
    return matches[0] as Job;
  }

  const root = repo ? await gitRoot(repo).catch(() => undefined) : undefined;
  const repoId = root ? await resolveRepoId(root) : undefined;
  let match: Job | undefined;

  if (root !== undefined && repoId !== undefined) {
    const byCheckout = matches.filter((job) => job.repoPath === root);

    match =
      byCheckout.length === 1
        ? byCheckout[0]
        : (byCheckout.length > 1 ? byCheckout : matches).find((job) => job.repoId === repoId);
  } else if (repo !== undefined) {
    const byPath = matches.filter((job) => job.repoPath === repo);

    match =
      matches.find((job) => job.repoId === repo) ?? (byPath.length === 1 ? byPath[0] : undefined);
  }

  if (!match) {
    const repos = matches.map((job) => job.repoId).join(", ");

    throw new ApiError(
      409,
      `${id} exists in several repos (${repos}); run the command inside one or pass --repo`,
    );
  }

  return match;
}

export function showJob(db: Queryable, job: Job): JobDetail {
  const runs = listRuns(db, job.key);
  const run = runs.at(-1);
  const current = getJob(db, job.key) ?? job;
  const jobs = listJobs(db);
  const links = jobLinks(jobs, listDependencies(db), jobs);
  // The last run may have used another agent than the one a waiting job starts next.
  const started = current.state === "queued" || current.state === "blocked" ? undefined : run;

  return {
    ...summary(current, run, links.get(current.key)),
    targetKind: current.targetKind,
    targetRef: current.targetRef,
    interactive: current.interactive,
    branch: current.branchName,
    worktree: current.worktreePath,
    prBaseBranch: current.prBaseBranch,
    agent: started?.agent ?? current.agent,
    model: started?.model ?? current.model,
    effort: started?.effort ?? current.effort,
    lastResult: run?.result ?? null,
    runs: runs.map(summarizeRun),
  };
}

export async function cancelJob(ctx: MillDeps, job: Job): Promise<CancelResult> {
  if (!canTransition(job.state as JobState, "cancelled")) {
    throw new ApiError(409, `${job.id} is ${job.state} and can't be cancelled`);
  }

  const lookup = job.threadId
    ? await ctx.runners[job.runner]?.show(job.threadId).catch(() => undefined)
    : undefined;
  const session = liveSession(lookup);
  const run = latestRun(ctx.db, job.key);

  if (!transition(ctx, job.key, { to: "cancelled", fields: { blockedReason: null } })) {
    const state = getJob(ctx.db, job.key)?.state ?? "gone";

    throw new ApiError(409, `${job.id} is ${state} and can't be cancelled`);
  }

  if (run && !run.endedAt) {
    endRun(ctx, run, { status: "cancelled" });
  }

  const interrupted = lookup !== "gone" && (await interruptSession(ctx, job, run));

  ctx.onSchedule();

  return {
    state: "cancelled",
    stillRunning: !interrupted && session !== undefined && busy(session),
    interrupted,
  };
}

async function interruptSession(ctx: MillDeps, job: Job, run: Run | undefined): Promise<boolean> {
  const runner = ctx.runners[job.runner];

  if (!job.threadId || !runner?.interrupt) {
    return false;
  }

  try {
    await runner.interrupt({ threadId: job.threadId, agent: run?.agent ?? job.agent });

    return true;
  } catch (error) {
    ctx.log(`interrupting ${job.id} failed: ${String(error)}`);

    return false;
  }
}

export async function requeueJob(ctx: MillDeps, job: Job, config: Config): Promise<RequeueResult> {
  const { db } = ctx;

  const moved = (await detectHandFinished(ctx, [job])).has(job.key);
  const current = getJob(db, job.key);
  const state = current?.state as JobState | undefined;

  // Finding the PR of a job that asked a question leaves it in needs_input.
  if (moved && state && state !== "needs_input") {
    updateJob(db, job.key, { pendingInputReason: null });
    ctx.onSchedule();

    return { state };
  }

  const run = latestRun(db, job.key);

  if (current && state === "awaiting_push") {
    const where = current.sessionLabel ?? `openmill show ${job.id}`;

    throw new ApiError(
      409,
      `${job.id} is waiting for a push, and openmill detects it automatically; push ${current.branchName} yourself, or ask the agent to push (${where})`,
    );
  }

  if (!current || !state || !REQUEUEABLE_STATES.includes(state)) {
    throw new ApiError(
      409,
      `${job.id} is ${state}; only failed and needs_input jobs can be requeued`,
    );
  }

  if (state === "needs_input") {
    if (canReopenNeedsInput(current) && (await sessionGone(ctx, current))) {
      // The agent taking over never read its prompt, so reopening its session would leave it idle.
      if (current.takeover) {
        await rerunWith(ctx, current, {});

        return { state: "queued" };
      }

      return reopenNeedsInput(ctx, current, config);
    }

    if (!current.prUrl) {
      if (!current.threadId) {
        throw new ApiError(
          409,
          `${job.id} has no open PR yet; open a PR for ${current.branchName} first`,
        );
      }

      throw needsInputReplyError(current);
    }

    transition(ctx, job.key, {
      from: ["needs_input"],
      to: "done",
      fields: { blockedReason: null, pendingInputReason: null },
    });
    ctx.onSchedule();

    return { state: "done" };
  }

  supportedRunner(current);

  transition(ctx, job.key, {
    from: ["failed"],
    to: "queued",
    fields: { blockedReason: null, pendingInputReason: null, nextRun: resumedRun(run) },
  });
  ctx.onSchedule();

  return { state: "queued" };
}

export async function handoffJob(
  ctx: MillDeps,
  job: Job,
  request: HandoffRequest,
): Promise<HandoffResult> {
  const moved = (await detectHandFinished(ctx, [job])).has(job.key);
  const current = getJob(ctx.db, job.key);

  if (moved) {
    ctx.onSchedule();
  }

  if (!current || !REQUEUEABLE_STATES.includes(current.state as JobState)) {
    throw new ApiError(
      409,
      moved
        ? `openmill found the PR of ${job.id}, so it's ${current?.state} now and has nothing to hand off`
        : `${job.id} is ${current?.state}; only failed and needs_input jobs can be handed off`,
    );
  }

  if (
    request.agent === current.agent &&
    request.model === undefined &&
    request.effort === undefined
  ) {
    throw new ApiError(
      409,
      `${job.id} already uses ${request.agent}; name another agent, pass --model or --effort, or run openmill requeue ${job.id}`,
    );
  }

  return rerunWith(ctx, current, request);
}

function canReopenNeedsInput(
  job: Job | undefined,
  threadId?: string,
): job is Job & { threadId: string } {
  return (
    job !== undefined &&
    job.state === "needs_input" &&
    job.threadId !== null &&
    (threadId === undefined || job.threadId === threadId) &&
    (job.prUrl === null || job.pendingInputReason !== null)
  );
}

function needsInputReplyError(job: Job): ApiError {
  const where = job.sessionLabel ?? `openmill show ${job.id}`;

  return new ApiError(
    409,
    `${job.id} is waiting for an answer; reply in its ${RUNNER_LABELS[job.runner]} session (${where})`,
  );
}

async function reopenNeedsInput(
  ctx: MillDeps,
  requested: Job,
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
    const job = getJob(ctx.db, requested.key);

    if (!canReopenNeedsInput(job)) {
      throw new ApiError(409, `${requested.id} changed while reopening its session; try again`);
    }

    const threadId = job.threadId;
    const replacement = await runner.reopen!({
      ...sessionRef(job, threadId, latestRun(ctx.db, job.key)),
      worktreeSetup: resolveRepoConfig(config, job.repoPath).rex_worktree_setup,
      isCurrent: () => canReopenNeedsInput(getJob(ctx.db, job.key), threadId),
    });

    if (!replacement) {
      throw new ApiError(409, `${job.id} changed while reopening its session; try again`);
    }

    if (!replacement.threadId) {
      throw needsInputReplyError(job);
    }

    saveReplacement(ctx, job.key, threadId, replacement);

    const run = latestRun(ctx.db, job.key);

    // Otherwise the status a reopened agent starts with would look like a new turn.
    if (run) {
      updateRun(ctx.db, run.id, { statusAt: new Date() });
    }

    ctx.onSchedule();

    return {
      state: "needs_input",
      reopened: true,
      sessionLabel: getJob(ctx.db, job.key)?.sessionLabel ?? null,
    };
  });
}

export function awaitsHandOff(job: Job): boolean {
  return job.prUrl === null && HAND_OFF_STATES.includes(job.state as JobState);
}

export async function detectHandFinished(ctx: MillDeps, jobs: Job[]): Promise<Set<number>> {
  const candidates = jobs.filter(awaitsHandOff);
  const found = await Promise.all(candidates.map((job) => findPr(ctx, job)));
  const moved = new Set<number>();

  for (const [index, job] of candidates.entries()) {
    const pr = found[index];
    const current = getJob(ctx.db, job.key);

    if (
      pr &&
      current &&
      HAND_OFF_STATES.includes(current.state as JobState) &&
      (await adoptPr(ctx, current, pr))
    ) {
      moved.add(job.key);
    }
  }

  return moved;
}

function summary(
  job: Job,
  run: Run | undefined,
  { dependsOn, parentId }: JobLinks = { dependsOn: [], parentId: null },
): JobSummary {
  return {
    id: job.id,
    repo: job.repoPath,
    repoId: job.repoId,
    state: job.state,
    reason: stopReason(job, run),
    runner: job.runner,
    workerId: job.workerId,
    workerName: job.workerName,
    pendingAction: job.pendingAction,
    threadId: job.threadId,
    sessionLabel: job.sessionLabel,
    threadLink: job.threadLink,
    prUrl: job.prUrl,
    prTitle: job.prTitle,
    dependsOn,
    parentId,
    updatedAt: job.updatedAt.getTime(),
  };
}

function summarizeRun(run: Run): RunSummary {
  return {
    id: run.id,
    kind: run.kind,
    agent: run.agent,
    model: run.model,
    effort: run.effort,
    gate: run.gate,
    trigger: run.trigger,
    startedAt: run.startedAt.getTime(),
    deliveredAt: run.deliveredAt?.getTime() ?? null,
    endedAt: run.endedAt?.getTime() ?? null,
    result: run.result,
  };
}
