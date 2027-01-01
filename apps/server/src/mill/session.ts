import {
  RUNNER_LABELS,
  buildContinuePrompt,
  buildFeaturePrompt,
  buildFollowupPrompt,
  buildInteractivePrompt,
  buildRestackPrompt,
  buildTakeoverPrompt,
  prLabel,
  resolvePrompt,
  resolveRepoConfig,
  stackParent,
  type Config,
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
  type Queryable,
  type Run,
} from "@openmill/db";
import { fetchDefaultBranch, git, remoteBranchExists, withRepoLock } from "../sys/git.ts";
import { runnerFor, type SessionReplacement, type StartedSession } from "../runner/types.ts";
import { sessionRef, type MillDeps } from "./context.ts";
import { continuesTurn } from "./handoff.ts";
import { closeSession, fail, send, transition } from "./lifecycle.ts";
import { interactiveReadyReason } from "./finish-run.ts";

export const RESUMED_MESSAGE =
  "openmill restarted this job. Check where you left off and continue until the work is done.";

export function launch(
  ctx: MillDeps,
  key: number,
  config: Config,
  onSessionStarted: () => void = () => {},
): void {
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
    agent: job.agent,
    model: job.model,
    effort: job.effort,
    kind: next?.kind ?? "feature",
    trigger: next?.trigger ?? null,
    gate: next?.gate ?? null,
    startSha: next?.startSha ?? null,
    restack: next?.restack ?? null,
    threadId: job.threadId,
  });
  const resumed = job.threadId !== null && !job.takeover && (next === null || next.resume);
  const message = resumed ? RESUMED_MESSAGE : undefined;

  void ctx.launches.track(key, async () => {
    try {
      // An earlier launch may have replaced the job's session.
      await startRun(ctx, getJob(ctx.db, key) ?? job, run, message, config, onSessionStarted);
    } catch (error) {
      if (latestRun(ctx.db, key)?.id === run.id) {
        fail(ctx, key, getRun(ctx.db, run.id), (error as Error).message ?? String(error));
        ctx.onSchedule();
      }
    }
  });
}

async function startRun(
  ctx: MillDeps,
  job: Job,
  run: Run,
  message: string | undefined,
  config: Config,
  onSessionStarted: () => void,
): Promise<void> {
  const isCurrentRun = () =>
    getJob(ctx.db, job.key)?.state === "running" && latestRun(ctx.db, job.key)?.id === run.id;

  const runner = runnerFor(ctx.runners, job);
  const readiness = await runner.ready(run.agent);

  if (!isCurrentRun()) {
    return;
  }

  if (!readiness.ok) {
    throw new Error(
      `${readiness.reason}. Once that's fixed, run openmill requeue ${job.id}. If it already is, run openmill server stop first.`,
    );
  }

  const branches = await withRepoLock(job.repoPath, async () => {
    if (!isCurrentRun()) {
      return undefined;
    }

    if (job.baseBranch && job.prBaseBranch) {
      return { baseBranch: job.baseBranch, prBaseBranch: job.prBaseBranch };
    }

    const resolved = await branchBase(ctx, job, config);

    if (!isCurrentRun()) {
      return undefined;
    }

    updateJob(ctx.db, job.key, resolved);

    return resolved;
  });

  if (!branches || !isCurrentRun()) {
    return;
  }

  const runPrompt = buildPrompt(ctx, job, run, branches.prBaseBranch, config);
  const prompt =
    runPrompt !== null && job.takeover
      ? buildTakeoverPrompt({
          prompt: runPrompt,
          kind: run.kind,
          branch: job.branchName,
          base: run.restack ? `origin/${run.restack.base}` : branches.baseBranch,
          prUrl: job.prUrl,
          ...job.takeover,
        })
      : runPrompt;
  const text = message ?? prompt;

  if (text === null) {
    throw new Error(`job ${job.id} has no target`);
  }

  const markDelivered = () => updateRun(ctx.db, run.id, { deliveredAt: new Date() });
  const setup = {
    worktreeSetup: resolveRepoConfig(config, job.repoPath).rex_worktree_setup,
    // Otherwise a long setup would use up the time the agent has to start.
    onWorktreeSetup: markDelivered,
  };

  markDelivered();

  if (job.threadId && !job.takeover) {
    const sent = await runner.send({
      ...sessionRef(job, job.threadId, run),
      ...setup,
      isCurrent: isCurrentRun,
      message: text,
      prompt,
    });

    if (!sent) {
      return;
    }

    saveReplacement(ctx, job.key, job.threadId, sent);

    if (!isCurrentRun()) {
      return;
    }
  } else {
    // The agent taking over never started a turn in this session, so there is nothing to resume.
    // Sending to it could make the runner reopen an older conversation from this worktree.
    if (job.threadId) {
      await closeSession(ctx, job);
      updateJob(ctx.db, job.key, { threadId: null, sessionLabel: null, agentSessionId: null });
    }

    const existingBranch = run.kind !== "feature";
    const started = await runner.start({
      ...setup,
      repoPath: job.repoPath,
      message: text,
      jobId: job.id,
      prLabel: prLabel(job),
      callerSessionId: job.rexSessionId,
      baseBranch: existingBranch ? `origin/${job.branchName}` : branches.baseBranch,
      branchName: job.branchName,
      worktreePath: job.worktreePath,
      interactive: job.interactive,
      existingBranch,
      takeover: job.takeover !== null,
      isCurrent: isCurrentRun,
      onAgentSession: (agentSessionId) => updateJob(ctx.db, job.key, { agentSessionId }),
      agent: run.agent ?? undefined,
      model: run.model ?? undefined,
      effort: run.effort ?? undefined,
    });

    if (!started || !attachSession(ctx, job, run, started)) {
      return;
    }
  }

  ctx.onChange();
  onSessionStarted();
}

// Saves a run's new session. Returns whether the job is still running it.
export function attachSession(
  ctx: MillDeps,
  job: Job,
  run: Run,
  { threadId, sessionLabel }: StartedSession,
): boolean {
  updateRun(ctx.db, run.id, { threadId });

  const current = getJob(ctx.db, job.key);

  if (!current || latestRun(ctx.db, job.key)?.id !== run.id) {
    return false;
  }

  if (current.threadId === null) {
    updateJob(ctx.db, job.key, { threadId, sessionLabel });
  }

  if (current.state !== "running") {
    if (current.threadId === null) {
      ctx.onChange();
    }

    return false;
  }

  if (job.interactive && run.kind === "feature") {
    send(ctx, "needs_input", job.key, interactiveReadyReason(RUNNER_LABELS[job.runner]));
  }

  return true;
}

// Only applies while the job is still on the session the runner replaced.
export function saveReplacement(
  ctx: MillDeps,
  key: number,
  replacedThreadId: string,
  { threadId, sessionLabel, agentSessionId }: SessionReplacement,
): void {
  if (threadId === undefined && sessionLabel === undefined && agentSessionId === undefined) {
    return;
  }

  if (getJob(ctx.db, key)?.threadId !== replacedThreadId) {
    return;
  }

  const run = latestRun(ctx.db, key);

  updateJob(ctx.db, key, {
    threadId,
    agentSessionId,
    sessionLabel: threadId !== undefined ? (sessionLabel ?? null) : sessionLabel,
  });

  if (run && threadId !== undefined) {
    updateRun(ctx.db, run.id, { threadId });
  }

  ctx.onChange();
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

function buildPrompt(
  ctx: MillDeps,
  job: Job,
  run: Run,
  prBaseBranch: string,
  config: Config,
): string | null {
  const target = promptTarget(job);
  const push = run.gate !== "closed";
  const branch = job.branchName;
  const restack = run.restack ?? job.restack;

  if (run.kind === "followup" && run.trigger && job.prUrl) {
    return buildFollowupPrompt({
      target,
      prUrl: job.prUrl,
      branch,
      threads: run.trigger.threads,
      checks: run.trigger.checks,
      changesRequestedReviewId: run.trigger.changesRequestedReviewId,
      push,
      instructions: resolvePrompt(config, "followup", job.repoPath).text,
    });
  }

  if (continuesTurn(run) && job.prUrl) {
    return buildContinuePrompt({ target, prUrl: job.prUrl, branch });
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
    return null;
  }

  return buildFeaturePrompt({
    target,
    branch,
    prBaseBranch,
    instructions: resolvePrompt(config, "feature", job.repoPath).text,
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
  ctx: MillDeps,
  job: Job,
  config: Config,
): Promise<{ baseBranch: string; prBaseBranch: string }> {
  const parent = liveStackParent(repoGraph(ctx.db, job.repoId), job.id, (id) =>
    findJob(ctx.db, job.repoId, id),
  );

  if (parent) {
    await git(job.repoPath, ["fetch", "origin", parent.branchName]).catch(() => {});

    const baseBranch = (await remoteBranchExists(job.repoPath, parent.branchName))
      ? `origin/${parent.branchName}`
      : parent.branchName;

    return { baseBranch, prBaseBranch: parent.branchName };
  }

  const requested = job.requestedBase ?? resolveRepoConfig(config, job.repoPath).base;

  if (requested) {
    return { baseBranch: requested, prBaseBranch: requested.replace(/^origin\//, "") };
  }

  const branch = await fetchDefaultBranch(job.repoPath);

  return { baseBranch: `origin/${branch}`, prBaseBranch: branch };
}

export function graphFor(repoJobs: Job[], edges: Array<[number, number]>): Map<string, string[]> {
  const byKey = new Map(repoJobs.map((job) => [job.key, job]));
  const graph = new Map<string, string[]>(repoJobs.map((job) => [job.id, []]));

  for (const [jobKey, dependsOnKey] of edges) {
    const job = byKey.get(jobKey);
    const dep = byKey.get(dependsOnKey);

    if (job && dep) {
      graph.get(job.id)?.push(dep.id);
    }
  }

  return graph;
}

// Returns block reasons for jobs whose persisted dependencies point outside their repoId group.
export function crossGroupBlocks(
  repoByKey: ReadonlyMap<number, Job>,
  allByKey: ReadonlyMap<number, Job>,
  edges: ReadonlyArray<readonly [number, number]>,
): Map<string, string> {
  const reasons = new Map<string, string>();

  for (const [jobKey, depKey] of edges) {
    const job = repoByKey.get(jobKey);

    if (!job || repoByKey.has(depKey) || reasons.has(job.id)) {
      continue;
    }

    const dep = allByKey.get(depKey);
    const label = dep ? `${dep.id} (${dep.repoId})` : `#${depKey}`;

    reasons.set(job.id, `dependency ${label} is in another repo group`);
  }

  return reasons;
}

export function repoGraph(db: Queryable, repoId: string): Map<string, string[]> {
  return graphFor(
    listJobs(db).filter((job) => job.repoId === repoId),
    listDependencies(db),
  );
}
