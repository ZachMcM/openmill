import { existsSync } from "node:fs";
import {
  FINISHED_STATES,
  HAND_OFF_STATES,
  REQUEUEABLE_STATES,
  canTransition,
  filterJobs,
  isRunner,
  resolveRepoConfig,
  treeParent,
  type CancelResult,
  type Config,
  type JobDetail,
  type JobList,
  type JobListQuery,
  type JobState,
  type JobSummary,
  type OpenResult,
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
  updateRun,
  type Job,
  type NextRunRecord,
  type Queryable,
  type Run,
} from "@openmill/db";
import { ApiError } from "../http/validate.ts";
import { liveThread, runnerFor, runnerLabel } from "../runner/types.ts";
import { gitRoot } from "../sys/git.ts";
import { sessionRef, type MillDeps } from "./context.ts";
import { settleInputRequest } from "./input-request.ts";
import { endRun, findPr, sessionGone, transition } from "./lifecycle.ts";
import { adoptPr } from "./pr-events.ts";
import { graphFor, saveReplacement } from "./session.ts";
import { busy } from "./turns.ts";

export async function listJobsView(
  db: Queryable,
  { since, state, repo, all }: JobListQuery,
): Promise<JobList> {
  const repoPath = repo
    ? await gitRoot(repo).catch(() => {
        throw new ApiError(400, `${repo} is not a git repository`);
      })
    : undefined;
  const allJobs = listJobs(db);
  const { jobs, hidden } = filterJobs(allJobs, {
    since: since === undefined ? undefined : new Date(since),
    states: state === undefined ? undefined : [state].flat(),
    repo: repoPath,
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

  for (const jobs of Map.groupBy(allJobs, (job) => job.repoPath).values()) {
    // Only this repo's jobs, since another repo can have a job with the same ID.
    const byKey = new Map(jobs.map((job) => [job.key, job]));
    const graph = graphFor(jobs, byKey, edges);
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

export async function resolveJob(db: Queryable, id: string, repo?: string): Promise<Job> {
  const matches = findJobsById(db, id);

  if (matches.length === 0) {
    throw new ApiError(404, `no job with id ${id}`);
  }

  if (matches.length === 1) {
    return matches[0] as Job;
  }

  const root = repo ? await gitRoot(repo).catch(() => undefined) : undefined;
  const match = matches.find((job) => job.repoPath === root);

  if (!match) {
    const repos = matches.map((job) => job.repoPath).join(", ");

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

  return {
    ...summary(current, run, links.get(current.key)),
    targetKind: current.targetKind,
    targetRef: current.targetRef,
    interactive: current.interactive,
    branch: current.branchName,
    worktree: current.worktreePath,
    prBaseBranch: current.prBaseBranch,
    agent: run?.agent ?? current.agent,
    model: run?.model ?? current.model,
    effort: run?.effort ?? current.effort,
    lastResult: run?.result ?? null,
    runs: runs.map(summarizeRun),
  };
}

export async function openJob(ctx: MillDeps, requested: Job, config: Config): Promise<OpenResult> {
  const { key } = requested;

  requireThread(ctx, requested);

  return ctx.launches.track(key, async () => {
    const job = getJob(ctx.db, key) ?? requested;
    const threadId = requireThread(ctx, job);

    // Reopening would bring back a worktree and branch that were cleaned up after the merge.
    if (job.state === "merged" && !existsSync(job.worktreePath) && (await sessionGone(ctx, job))) {
      throw new ApiError(409, `${job.id} is merged and its worktree was removed`);
    }

    const { hint, ...replacement } = await runnerFor(ctx.runners, job).open({
      ...sessionRef(job, threadId, latestRun(ctx.db, key)),
      worktreeSetup: resolveRepoConfig(config, job.repoPath).rex_worktree_setup,
      isCurrent: () => ownsSession(ctx, job),
    });

    saveReplacement(ctx, key, threadId, replacement);

    const run = latestRun(ctx.db, key);

    // The turn that asked for a decision ended with the session that was replaced.
    if (replacement.threadId) {
      settleInputRequest(ctx, key);
    }

    // Otherwise the status a reopened agent starts with would look like a new turn.
    if (run && replacement.threadId) {
      updateRun(ctx.db, run.id, { statusAt: new Date() });
    }

    return { hint: hint ?? null };
  });
}

function requireThread(ctx: MillDeps, job: Job): string {
  if (!job.threadId) {
    throw new ApiError(409, `${job.id} has no ${runnerLabel(ctx.runners, job)} thread yet`);
  }

  return job.threadId;
}

// add --force, prune and a merged PR all drop the session a job had.
function ownsSession(ctx: MillDeps, { key, threadId, state }: Job): boolean {
  const current = getJob(ctx.db, key);

  return (
    current?.threadId === threadId &&
    (current.state === state || !FINISHED_STATES.includes(current.state as JobState))
  );
}

export async function cancelJob(ctx: MillDeps, job: Job): Promise<CancelResult> {
  if (!canTransition(job.state as JobState, "cancelled")) {
    throw new ApiError(409, `${job.id} is ${job.state} and can't be cancelled`);
  }

  const lookup = job.threadId
    ? await ctx.runners[job.runner]?.show(job.threadId).catch(() => undefined)
    : undefined;
  const thread = liveThread(lookup);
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
    runner: job.runner,
    threadId: job.threadId,
    threadLink: job.threadLink,
    stillRunning: !interrupted && thread !== undefined && busy(thread),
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

export async function requeueJob(ctx: MillDeps, job: Job): Promise<JobState> {
  const { db } = ctx;

  if (getJob(db, job.key)?.inputRequest) {
    throw new ApiError(
      409,
      `${job.id} is waiting for your decision; reply in its ${runnerLabel(ctx.runners, job)} thread (openmill open ${job.id}), or run openmill ack ${job.id} if its PR needs no changes`,
    );
  }

  if ((await detectHandFinished(ctx, [job])).has(job.key)) {
    ctx.onSchedule();

    return getJob(db, job.key)?.state as JobState;
  }

  const current = getJob(db, job.key);
  const state = current?.state as JobState | undefined;
  const run = latestRun(db, job.key);

  if (current && state === "awaiting_push") {
    throw new ApiError(
      409,
      `${job.id} is waiting for a push, and openmill detects it automatically; push ${current.branchName} yourself, or ask the agent to push (openmill open ${job.id})`,
    );
  }

  if (!current || !state || !REQUEUEABLE_STATES.includes(state)) {
    throw new ApiError(
      409,
      `${job.id} is ${state}; only failed and needs_input jobs can be requeued`,
    );
  }

  if (state === "needs_input") {
    if (!current.prUrl) {
      throw new ApiError(
        409,
        current.threadId
          ? `${job.id} is waiting for an answer; reply in its ${runnerLabel(ctx.runners, job)} thread (openmill open ${job.id})`
          : `${job.id} has no open PR yet; open a PR for ${current.branchName} first`,
      );
    }

    transition(ctx, job.key, {
      from: ["needs_input"],
      to: "done",
      fields: { blockedReason: null },
    });
    ctx.onSchedule();

    return "done";
  }

  if (!isRunner(current.runner)) {
    throw new ApiError(
      409,
      `${job.id} ran in ${runnerLabel(ctx.runners, current)}, which openmill no longer starts jobs in; add its target again with --id ${job.id} --force to start over`,
    );
  }

  const nextRun = run && run.kind !== "feature" ? resumeOf(run) : null;

  transition(ctx, job.key, {
    from: ["failed"],
    to: "queued",
    fields: { blockedReason: null, nextRun },
  });
  ctx.onSchedule();

  return "queued";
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
  const runReason =
    job.state === "needs_input" || job.state === "failed" ? (run?.result?.reason ?? null) : null;

  return {
    id: job.id,
    repo: job.repoPath,
    state: job.state,
    reason: job.inputRequest?.reason ?? job.blockedReason ?? runReason,
    awaitingDecision: job.inputRequest !== null,
    runner: job.runner,
    threadId: job.threadId,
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

function resumeOf(run: Run): NextRunRecord {
  return {
    kind: run.kind as NextRunRecord["kind"],
    trigger: run.trigger,
    gate: run.gate,
    startSha: run.startSha,
    resume: true,
    ...(run.restack ? { restack: run.restack } : {}),
  };
}
