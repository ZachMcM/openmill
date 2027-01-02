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
  runnerManagesWorktree,
  type Config,
  type PromptTarget,
  type StateJob,
  type StateRun,
} from "@openmill/core";
import { ApiClientError } from "@openmill/server/client";
import {
  runnerFor,
  type SessionReplacement,
  type StartSessionInput,
  type StartedSession,
} from "../runner/types.ts";
import { prepareSessionWorktree } from "../runner/worktree.ts";
import { fetchDefaultBranch, git, remoteBranchExists, withRepoLock } from "../sys/git.ts";
import { sessionRef, type MillDeps } from "./context.ts";
import { interactiveReadyReason } from "./finish-run.ts";
import { continuesTurn } from "./handoff.ts";
import { closeSession, fail, send } from "./lifecycle.ts";
import { isCutOff, whenReachable } from "./reachable.ts";

export const RESUMED_MESSAGE =
  "openmill restarted this job. Check where you left off and continue until the work is done.";

export function launch(
  ctx: MillDeps,
  key: number,
  config: Config,
  onSessionStarted: () => void = () => {},
): void {
  const launched = ctx.launches.track(key, async () => {
    let run: StateRun | undefined;

    try {
      const claimed = await ctx.state.claimLaunch(key);

      run = claimed.run;

      const message = claimed.resumed ? RESUMED_MESSAGE : undefined;
      const latest = ctx.state.getJob(key) ?? claimed.job;

      await startRun(ctx, latest, run, claimed.stackParent, message, config, onSessionStarted);
    } catch (error) {
      if (
        !run &&
        error instanceof ApiClientError &&
        (error.status === 404 || error.status === 409)
      ) {
        return;
      }

      if (run && isCutOff(ctx, error)) {
        return;
      }

      if (run && ctx.state.latestRun(key)?.id === run.id) {
        const { id } = run;

        await whenReachable(ctx, () =>
          fail(ctx, key, ctx.state.getRun(id), (error as Error).message ?? String(error)),
        );
        ctx.onSchedule();
      } else if (!run) {
        ctx.log(`claiming launch for job ${key} failed: ${String(error)}`);
        // If claimLaunch committed on the server before the reply was lost, refresh and fail the
        // undelivered run so the job does not sit stranded in running with no session.
        await ctx.state.refresh().catch(() => {});

        const current = ctx.state.getJob(key);
        const latest = ctx.state.latestRun(key);

        if (current?.state === "running" && latest && latest.deliveredAt === null) {
          await fail(
            ctx,
            key,
            latest,
            `claiming launch lost its reply before starting: ${String(error)}`,
          ).catch(() => {});
          ctx.onSchedule();
        }
      }
    }
  });

  launched.catch((error: unknown) => ctx.log(`launching job ${key} failed: ${String(error)}`));
}

async function startRun(
  ctx: MillDeps,
  job: StateJob,
  run: StateRun,
  stackParent: StateJob | null,
  message: string | undefined,
  config: Config,
  onSessionStarted: () => void,
): Promise<void> {
  const isCurrentRun = () =>
    ctx.state.getJob(job.key)?.state === "running" && ctx.state.latestRun(job.key)?.id === run.id;

  const runner = runnerFor(ctx.runners, job);
  const readiness = await runner.ready(run.agent);

  if (!isCurrentRun()) {
    return;
  }

  if (!readiness.ok) {
    throw new Error(
      `${readiness.reason}. Once that's fixed, run openmill requeue ${job.id}. If it already is, run openmill worker stop first.`,
    );
  }

  const branches = await withRepoLock(job.repoPath, async () => {
    if (!isCurrentRun()) {
      return undefined;
    }

    if (job.baseBranch && job.prBaseBranch) {
      return { baseBranch: job.baseBranch, prBaseBranch: job.prBaseBranch };
    }

    return branchBase(job, stackParent, config);
  });

  if (!branches || !isCurrentRun()) {
    return;
  }

  // Outside the repo lock, because this waits for as long as the server is unreachable.
  if (!job.baseBranch || !job.prBaseBranch) {
    await whenReachable(ctx, () => ctx.state.patchJob(job.key, branches));

    if (!isCurrentRun()) {
      return;
    }
  }

  const runPrompt = buildPrompt(job, run, branches.prBaseBranch, config);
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

  const markDelivered = () =>
    whenReachable(ctx, () => ctx.state.patchRun(run.id, { deliveredAt: Date.now() })).then(
      () => {},
    );
  const setup = {
    worktreeSetup: resolveRepoConfig(config, job.repoPath).rex_worktree_setup,
    // Otherwise a long setup would use up the time the agent has to start.
    onWorktreeSetup: markDelivered,
  };

  await markDelivered();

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

    const replaced = job.threadId;

    await whenReachable(ctx, () => saveReplacement(ctx, job.key, replaced, sent));

    if (!isCurrentRun()) {
      return;
    }
  } else {
    // The agent taking over never started a turn in this session, so there is nothing to resume.
    // Sending to it could make the runner reopen an older conversation from this worktree.
    if (job.threadId) {
      await closeSession(ctx, job);
      await whenReachable(ctx, () =>
        ctx.state.patchJob(job.key, {
          threadId: null,
          threadLink: null,
          sessionLabel: null,
          agentSessionId: null,
        }),
      );
    }

    const existingBranch = run.kind !== "feature";
    const input: StartSessionInput = {
      ...setup,
      repoPath: job.repoPath,
      message: text,
      jobId: job.id,
      prLabel: prLabel(job),
      callerSessionId: job.rexSessionId,
      baseBranch: existingBranch ? `origin/${job.branchName}` : branches.baseBranch,
      branchName: job.branchName,
      worktreePath: job.worktreePath,
      owner: job,
      interactive: job.interactive,
      existingBranch,
      takeover: job.takeover !== null,
      isCurrent: isCurrentRun,
      onAgentSession: (agentSessionId) =>
        whenReachable(ctx, () => ctx.state.patchJob(job.key, { agentSessionId })).then(() => {}),
      agent: run.agent ?? undefined,
      model: run.model ?? undefined,
      effort: run.effort ?? undefined,
    };

    if (!runnerManagesWorktree(job.runner)) {
      const dirs = await prepareSessionWorktree(input, ctx);

      if (!dirs) {
        return;
      }

      Object.assign(input, dirs);
    }

    const started = await runner.start(input);

    if (!started || !(await attachSession(ctx, job, run, started))) {
      return;
    }
  }

  onSessionStarted();
}

async function closeCancelledSession(
  ctx: MillDeps,
  job: StateJob,
  threadId: string,
): Promise<boolean> {
  try {
    await ctx.runners[job.runner]?.close?.(threadId);

    return true;
  } catch (error) {
    ctx.log(`closing cancelled launch session ${threadId} of ${job.id} failed: ${String(error)}`);

    return false;
  }
}

async function handleCancelledAttach(
  ctx: MillDeps,
  job: StateJob,
  threadId: string,
): Promise<false> {
  const closed = await closeCancelledSession(ctx, job, threadId);

  if (closed) {
    await ctx.state.patchJob(job.key, { pendingAction: null }).catch(() => {});
  }

  return false;
}

function isCancelling(job: StateJob | undefined): boolean {
  return job?.state === "cancelled" || job?.pendingAction === "cancel";
}

// Saves a run's new session. Returns whether the job is still running it.
export function attachSession(
  ctx: MillDeps,
  job: StateJob,
  run: StateRun,
  started: StartedSession,
  retryMs?: number,
): Promise<boolean> {
  return whenReachable(ctx, () => tryAttachSession(ctx, job, run, started), retryMs);
}

async function tryAttachSession(
  ctx: MillDeps,
  job: StateJob,
  run: StateRun,
  { threadId, sessionLabel, turnId, threadLink, worktreePath }: StartedSession,
): Promise<boolean> {
  const before = ctx.state.getJob(job.key);

  if (isCancelling(before)) {
    return handleCancelledAttach(ctx, job, threadId);
  }

  if (!before || ctx.state.latestRun(job.key)?.id !== run.id) {
    return false;
  }

  await ctx.state.patchRun(run.id, { threadId, runnerRunId: turnId });

  let after: StateJob | undefined;

  if (before.threadId === null) {
    try {
      after = await ctx.state.patchJob(job.key, {
        threadId,
        sessionLabel: sessionLabel ?? null,
        threadLink,
        worktreePath: worktreePath ?? undefined,
      });
    } catch (error) {
      await ctx.state.refresh().catch(() => {});

      if (isCancelling(ctx.state.getJob(job.key))) {
        return handleCancelledAttach(ctx, job, threadId);
      }

      throw error;
    }
  }

  const latest = ctx.state.getJob(job.key);

  if (isCancelling(after) || isCancelling(latest)) {
    return handleCancelledAttach(ctx, job, threadId);
  }

  if (!latest || latest.state !== "running" || ctx.state.latestRun(job.key)?.id !== run.id) {
    return false;
  }

  if (job.interactive && run.kind === "feature") {
    send(ctx, "needs_input", job.key, interactiveReadyReason(RUNNER_LABELS[job.runner]));
  }

  return true;
}

// Only applies while the job is still on the session the runner replaced.
export async function saveReplacement(
  ctx: MillDeps,
  key: number,
  replacedThreadId: string,
  { threadId, sessionLabel, agentSessionId, turnId, threadLink, worktreePath }: SessionReplacement,
): Promise<void> {
  if (ctx.state.getJob(key)?.threadId !== replacedThreadId) {
    return;
  }

  const run = ctx.state.latestRun(key);

  // The job goes last, because a repeat after a lost connection stops once it has the new session.
  if (run && (threadId !== undefined || turnId !== undefined)) {
    await ctx.state.patchRun(run.id, { threadId, runnerRunId: turnId });
  }

  if (
    threadId !== undefined ||
    sessionLabel !== undefined ||
    agentSessionId !== undefined ||
    threadLink !== undefined ||
    worktreePath != null
  ) {
    await ctx.state.patchJob(key, {
      threadId,
      agentSessionId,
      threadLink,
      worktreePath: worktreePath ?? undefined,
      sessionLabel: threadId === undefined ? sessionLabel : (sessionLabel ?? null),
    });
  }
}

function promptTarget(job: StateJob): PromptTarget | undefined {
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
  job: StateJob,
  run: StateRun,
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

async function branchBase(
  job: StateJob,
  parent: StateJob | null,
  config: Config,
): Promise<{ baseBranch: string; prBaseBranch: string }> {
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
