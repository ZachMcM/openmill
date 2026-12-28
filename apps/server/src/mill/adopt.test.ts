import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_CONFIG,
  jobsToStart,
  resolvePaths,
  worktreePath,
  type Config,
  type JobState,
} from "@openmill/core";
import {
  getJob,
  insertJob,
  listDependencies,
  listJobs,
  openDb,
  saveObservation,
  updateJob,
  type Db,
} from "@openmill/db";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { GitHub, ViewedPr } from "../github/client.ts";
import { validateRexSettings } from "../runner/rex/agents.ts";
import { validateT3Settings } from "../runner/t3.ts";
import type { StartThreadInput, ThreadState } from "../runner/types.ts";
import { listJobsView } from "./actions.ts";
import { addJob } from "./add.ts";
import { adoptJob } from "./adopt.ts";
import type { MillDeps } from "./context.ts";
import { createFollowupRunner } from "./followups.ts";
import { adoptPr, applyPrEvents } from "./pr-events.ts";
import { graphFor, launch } from "./session.ts";
import { makeMillDeps, makeRunner } from "./test-helpers.ts";
import { applyThread } from "./threads.ts";

let db: Db;
const tempDirs: string[] = [];

function run(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function commit(cwd: string, name: string): string {
  writeFileSync(join(cwd, name), `${name}\n`);
  run(cwd, "add", name);
  run(cwd, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", name);

  return run(cwd, "rev-parse", "HEAD");
}

function createRepo(originUrl?: string): { root: string; repo: string; origin: string } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "openmill-adopt-")));
  const origin = join(root, "origin.git");
  const repo = join(root, "repo");

  tempDirs.push(root);
  run(root, "init", "-q", "--bare", origin);
  run(root, "init", "-q", "-b", "main", repo);
  run(repo, "remote", "add", "origin", originUrl ?? origin);
  commit(repo, "init");

  if (!originUrl) {
    run(repo, "push", "-q", "origin", "main");
    run(origin, "symbolic-ref", "HEAD", "refs/heads/main");
  }

  return { root, repo, origin };
}

function makePr(overrides: Partial<ViewedPr> = {}): ViewedPr {
  return {
    url: "https://github.com/org/repo/pull/42",
    title: "Add OAuth",
    number: 42,
    state: "OPEN",
    isDraft: false,
    headRefName: "feat/oauth",
    baseRefName: "main",
    headRefOid: "abc1234",
    isCrossRepository: false,
    ...overrides,
  };
}

function makeThread(overrides: Partial<ThreadState> = {}): ThreadState {
  return {
    threadId: "t-42",
    title: "oauth",
    link: "https://app.t3.codes/threads/p/t-42",
    status: "completed",
    activeRunId: null,
    latestRunId: "run:1",
    pendingRequestCount: 0,
    pendingBackgroundTasks: 0,
    branch: "feat/oauth",
    worktreePath: null,
    linkedPullRequestUrl: null,
    error: null,
    ...overrides,
  };
}

function makeDeps(
  options: {
    viewPr?: GitHub["viewPr"];
    findOpenPr?: GitHub["findOpenPr"];
    threads?: ThreadState[];
    started?: StartThreadInput[];
    scheduled?: () => void;
  } = {},
): MillDeps {
  const worktreesRoot = mkdtempSync(join(tmpdir(), "openmill-home-"));

  tempDirs.push(worktreesRoot);

  return makeMillDeps({
    db,
    paths: resolvePaths(worktreesRoot),
    runners: {
      rex: makeRunner({ validateSettings: validateRexSettings }),
      t3: makeRunner({
        validateSettings: validateT3Settings,
        start: async (input) => {
          options.started?.push(input);

          return {
            threadId: "t-new",
            link: "https://app.t3.codes/threads/p/t-new",
            runId: "run:1",
            worktreePath: join(worktreesRoot, "t3-wt"),
          };
        },
        send: async () => ({ runId: "run:2" }),
        // t3 thread list leaves out the branch and worktree.
        list: async () =>
          (options.threads ?? []).map((thread) => ({
            ...thread,
            branch: null,
            worktreePath: null,
          })),
        show: async (id) => options.threads?.find((thread) => thread.threadId === id),
      }),
    },
    github: {
      findOpenPr: options.findOpenPr ?? (async () => undefined),
      ...(options.viewPr ? { viewPr: options.viewPr } : {}),
    },
    onSchedule: options.scheduled ?? (() => {}),
  });
}

beforeEach(() => {
  db = openDb(":memory:");
});

afterEach(() => {
  db.close();

  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop() as string, { recursive: true, force: true });
  }
});

describe("adoptJob", () => {
  it("adopts an open PR by URL, attaches a matching T3 thread, and schedules immediately", async () => {
    const { repo } = createRepo("https://github.com/org/repo.git");
    const pr = makePr();
    let scheduled = 0;
    const ctx = makeDeps({
      viewPr: async () => pr,
      threads: [
        makeThread({
          worktreePath: join(repo, "..", "t3-oauth"),
          linkedPullRequestUrl: pr.url,
        }),
      ],
      scheduled: () => {
        scheduled += 1;
      },
    });

    const result = await adoptJob(
      ctx,
      {
        repo,
        target: "https://github.com/org/repo/pull/42/files",
        dependsOn: [],
      },
      DEFAULT_CONFIG,
    );

    expect(result).toEqual({
      id: "feat-oauth",
      state: "done",
      runner: "t3",
      agent: null,
      branch: "feat/oauth",
      prBaseBranch: "main",
      prUrl: pr.url,
      dependsOn: [],
      threadId: "t-42",
    });
    expect(scheduled).toBe(1);

    const job = listJobs(db)[0];

    expect(job).toMatchObject({
      id: "feat-oauth",
      targetKind: "pr",
      targetRef: pr.url,
      state: "done",
      branchName: "feat/oauth",
      baseBranch: "origin/main",
      prBaseBranch: "main",
      prUrl: pr.url,
      prTitle: "Add OAuth",
      threadId: "t-42",
      threadLink: "https://app.t3.codes/threads/p/t-42",
    });
  });

  it("stamps the configured runner and agent, and requires an agent for Rex", async () => {
    const { repo } = createRepo("https://github.com/org/repo.git");
    const ctx = makeDeps({ viewPr: async () => makePr() });
    const request = { repo, target: "42", dependsOn: [], effort: "high" };

    await expect(adoptJob(ctx, request, DEFAULT_CONFIG)).rejects.toThrow(
      /needs an agent and a model to use the effort "high"/,
    );

    const rex: Config = { ...DEFAULT_CONFIG, runner: "rex" };

    await expect(adoptJob(ctx, request, rex)).rejects.toMatchObject({ status: 400 });

    const rexClaude: Config = { ...DEFAULT_CONFIG, runner: "rex", agent: "claude" };

    await adoptJob(ctx, request, rexClaude);
    expect(listJobs(db)).toMatchObject([
      { runner: "rex", agent: "claude", model: null, effort: "high" },
    ]);
  });

  it("picks the runner from the request, then the repo's config", async () => {
    const { repo } = createRepo("https://github.com/org/repo.git");
    const lookups: Array<string | undefined> = [];
    const ctx = makeDeps({
      viewPr: async (_repo, ref) =>
        makePr({
          number: Number(ref),
          url: `https://github.com/org/repo/pull/${ref}`,
          headRefName: `feat/${ref}`,
        }),
    });

    ctx.runners.rex = makeRunner({
      callerSessionId: async (block) => {
        lookups.push(block);

        return "session-1";
      },
    });

    const request = { repo, dependsOn: [], rexBlock: "block-1" };
    const t3Default: Config = { ...DEFAULT_CONFIG, agent: "claude" };
    const rexRepo: Config = {
      ...DEFAULT_CONFIG,
      repos: { [repo]: { runner: "rex", agent: "codex", model: "gpt" } },
    };

    await adoptJob(ctx, { ...request, target: "1", runner: "t3" }, rexRepo);
    expect(lookups).toEqual([]);

    await adoptJob(ctx, { ...request, target: "2", runner: "rex", agent: "claude" }, t3Default);
    await adoptJob(ctx, { ...request, target: "3" }, rexRepo);
    expect(lookups).toEqual(["block-1", "block-1"]);

    expect(listJobs(db).toSorted((a, b) => a.id.localeCompare(b.id))).toMatchObject([
      { id: "feat-1", runner: "t3", agent: null, model: null, rexSessionId: null },
      { id: "feat-2", runner: "rex", agent: "claude", model: null, rexSessionId: "session-1" },
      { id: "feat-3", runner: "rex", agent: "codex", model: "gpt", rexSessionId: "session-1" },
    ]);
  });

  it("auto-infers dependency edges from the PR base branch and lets children stack and restack", async () => {
    const { repo } = createRepo();
    const ctx = makeDeps({
      viewPr: async (_repo, ref) =>
        ref === "10"
          ? makePr({
              url: "https://github.com/org/repo/pull/10",
              number: 10,
              headRefName: "feat/parent",
              baseRefName: "main",
            })
          : makePr({
              url: "https://github.com/org/repo/pull/11",
              number: 11,
              headRefName: "feat/child",
              baseRefName: "feat/parent",
            }),
    });

    const parent = await adoptJob(ctx, { repo, target: "#10", dependsOn: [] }, DEFAULT_CONFIG);
    const child = await adoptJob(ctx, { repo, target: "#11", dependsOn: [] }, DEFAULT_CONFIG);

    expect(child.dependsOn).toEqual([parent.id]);

    // Queue a brand-new job stacked on top of the adopted child PR.
    const grandchild = await addJob(
      ctx,
      {
        repo,
        id: "grandchild",
        idSource: "explicit",
        target: { kind: "prompt", text: "Add docs" },
        dependsOn: [child.id],
        interactive: false,
        force: false,
      },
      DEFAULT_CONFIG,
    );

    expect(grandchild).toEqual({ id: "grandchild", action: "added", runner: "t3", agent: null });

    const jobs = listJobs(db);
    const graph = graphFor(jobs, new Map(jobs.map((job) => [job.key, job])), listDependencies(db));
    const states = new Map(
      jobs.map((job) => [
        job.id,
        {
          id: job.id,
          state: job.state as JobState,
          blockedReason: job.blockedReason,
          prUrl: job.prUrl,
        },
      ]),
    );

    // Adopted PR satisfies dependency immediately so grandchild is ready to start.
    expect(jobsToStart(graph, states, 4)).toEqual(["grandchild"]);

    // Merging the adopted parent marks the adopted child for restack onto main.
    const parentRow = jobs.find((job) => job.id === parent.id);
    const childRow = jobs.find((job) => job.id === child.id);

    applyPrEvents(ctx, parentRow!.key, ["merged"], {
      state: "MERGED",
      headSha: "deadbeef",
      checks: { state: "SUCCESS", checks: [] },
      unresolvedThreads: [],
      heldThreads: [],
      latestReviewId: null,
      threadComments: {},
      changesRequestedReviewId: null,
    });

    expect(getJob(db, childRow!.key)?.restack).toEqual({ base: "main", cut: "deadbeef" });
  });

  it("rejects --deps when an open PR targets a different branch than its live stack parent", async () => {
    const { repo } = createRepo();
    const ctx = makeDeps({
      viewPr: async () =>
        makePr({
          url: "https://github.com/org/repo/pull/20",
          number: 20,
          headRefName: "feat/child",
          baseRefName: "main",
        }),
    });

    insertJob(db, {
      id: "parent",
      repoPath: repo,
      targetKind: "prompt",
      targetRef: "parent",
      branchName: "openmill/parent",
      worktreePath: join(repo, "..", "wt-parent"),
      state: "done",
      prUrl: "https://github.com/org/repo/pull/19",
      prBaseBranch: "main",
    });

    await expect(
      adoptJob(ctx, { repo, target: "#20", dependsOn: ["parent"] }, DEFAULT_CONFIG),
    ).rejects.toThrow(/targets "main", not dependency parent's branch "openmill\/parent"/);
  });

  it("adopts a branch with no open PR yet into needs_input and promotes it when a PR opens", async () => {
    const { repo } = createRepo();

    run(repo, "branch", "feat/wip", "main");

    const ctx = makeDeps({ findOpenPr: async () => undefined });
    const adopted = await adoptJob(
      ctx,
      { repo, target: "feat/wip", dependsOn: [] },
      DEFAULT_CONFIG,
    );

    expect(adopted).toEqual({
      id: "feat-wip",
      state: "needs_input",
      runner: "t3",
      agent: null,
      branch: "feat/wip",
      prBaseBranch: "main",
      prUrl: null,
      dependsOn: [],
      threadId: null,
    });

    const row = listJobs(db)[0]!;

    expect(row.repoPath).toBe(repo);
    expect(row.worktreePath).toBe(worktreePath(ctx.paths, repo, "feat-wip"));
    expect(row.targetKind).toBe("branch");
    expect(row.blockedReason).toMatch(/waiting for an open PR/);

    const stacked = await addJob(
      ctx,
      {
        repo,
        id: "child",
        idSource: "explicit",
        target: { kind: "prompt", text: "Stack on adopted branch" },
        dependsOn: [adopted.id],
        interactive: false,
        force: false,
      },
      DEFAULT_CONFIG,
    );

    expect(stacked).toEqual({ id: "child", action: "added", runner: "t3", agent: null });
    expect((await listJobsView(ctx.db, { repo })).jobs.map((job) => job.id)).toEqual([
      "feat-wip",
      "child",
    ]);

    const promoted = await adoptPr(ctx, row, {
      url: "https://github.com/org/repo/pull/99",
      title: "Add OAuth",
      state: "OPEN",
      baseRefName: "release",
    });

    expect(promoted).toBe(true);
    expect(getJob(db, row.key)).toMatchObject({
      state: "done",
      prUrl: "https://github.com/org/repo/pull/99",
      prBaseBranch: "release",
      baseBranch: "origin/release",
      blockedReason: null,
    });
  });

  it("rejects closed/merged PRs, fork PRs, wrong-repo PRs, default branch, and duplicates", async () => {
    const { repo } = createRepo("https://github.com/org/repo.git");

    await expect(
      adoptJob(
        makeDeps({ viewPr: async () => makePr({ state: "MERGED" }) }),
        {
          repo,
          target: "#42",
          dependsOn: [],
        },
        DEFAULT_CONFIG,
      ),
    ).rejects.toThrow(/only open PRs/);

    await expect(
      adoptJob(
        makeDeps({ viewPr: async () => makePr({ isCrossRepository: true }) }),
        {
          repo,
          target: "#42",
          dependsOn: [],
        },
        DEFAULT_CONFIG,
      ),
    ).rejects.toThrow(/from a fork/);

    await expect(
      adoptJob(
        makeDeps({ viewPr: async () => makePr() }),
        {
          repo,
          target: "https://github.com/other/repo/pull/42",
          dependsOn: [],
        },
        DEFAULT_CONFIG,
      ),
    ).rejects.toThrow(/belongs to other\/repo/);

    const { repo: localRepo } = createRepo();

    await expect(
      adoptJob(makeDeps(), { repo: localRepo, target: "main", dependsOn: [] }, DEFAULT_CONFIG),
    ).rejects.toThrow(/default branch/);

    await expect(
      adoptJob(
        makeDeps(),
        { repo: localRepo, target: "does-not-exist", dependsOn: [] },
        DEFAULT_CONFIG,
      ),
    ).rejects.toThrow(/not found locally or on origin/);

    const pr = makePr();
    const ctx = makeDeps({ viewPr: async () => pr });

    await adoptJob(ctx, { repo: localRepo, target: "#42", dependsOn: [] }, DEFAULT_CONFIG);
    await expect(
      adoptJob(ctx, { repo: localRepo, target: "#42", dependsOn: [] }, DEFAULT_CONFIG),
    ).rejects.toThrow(/already tracked/);
  });

  it("starts a follow-up thread on origin/<branch> for a threadless adopted PR", async () => {
    const { repo } = createRepo();
    const branch = "feat/adopted-followup";

    run(repo, "checkout", "-q", "-b", branch);

    const headSha = commit(repo, "feature");

    run(repo, "push", "-q", "origin", branch);
    run(repo, "checkout", "-q", "main");

    const pr = makePr({ headRefName: branch, headRefOid: headSha });
    const started: StartThreadInput[] = [];
    const ctx = makeDeps({ viewPr: async () => pr, started });

    await adoptJob(ctx, { repo, target: "#42", dependsOn: [] }, DEFAULT_CONFIG);

    const job = listJobs(db)[0]!;

    saveObservation(db, {
      jobKey: job.key,
      prUrl: pr.url,
      polledAt: new Date(),
      state: "OPEN",
      headSha,
      checks: {
        state: "FAILURE",
        checks: [{ name: "test", status: "COMPLETED", conclusion: "FAILURE" }],
      },
      unresolvedThreads: [],
      heldThreads: [],
      latestReviewId: null,
      threadComments: {},
      changesRequestedReviewId: null,
    });

    const followups = createFollowupRunner(ctx, { get: () => DEFAULT_CONFIG });

    followups.run();
    await followups.close();

    const queued = getJob(db, job.key)!;

    expect(queued.state).toBe("queued");
    expect(queued.nextRun).toMatchObject({ kind: "followup", startSha: headSha });

    launch(ctx, job.key, DEFAULT_CONFIG);
    await ctx.launches.drain();

    expect(started).toHaveLength(1);
    expect(started[0]).toMatchObject({
      repoPath: repo,
      branchName: branch,
      baseBranch: `origin/${branch}`,
    });
    expect(getJob(db, job.key)).toMatchObject({
      state: "running",
      threadId: "t-new",
    });
  });

  it("only attaches a thread that is on the PR's branch, whatever PRs other threads link", async () => {
    const { repo } = createRepo();
    const pr = makePr();
    const other = makeThread({
      threadId: "t-other",
      branch: "feat/other",
      linkedPullRequestUrl: pr.url,
    });
    const own = makeThread({ threadId: "t-own", linkedPullRequestUrl: pr.url });
    const request = { repo, target: "#42", dependsOn: [] };

    const alone = await adoptJob(
      makeDeps({ viewPr: async () => pr, threads: [other] }),
      request,
      DEFAULT_CONFIG,
    );

    expect(alone.threadId).toBeNull();

    updateJob(db, listJobs(db)[0]!.key, { state: "cancelled" });

    const both = await adoptJob(
      makeDeps({ viewPr: async () => pr, threads: [other, own] }),
      {
        ...request,
        id: "oauth-again",
      },
      DEFAULT_CONFIG,
    );

    expect(both.threadId).toBe("t-own");
  });

  it("handles manual edit turns and refuses to overwrite worktreePath with the main repo on an adopted PR thread", async () => {
    const { root, repo } = createRepo();
    const branch = "feat/attached";
    const wt = join(root, "wt-attached");

    run(repo, "worktree", "add", "-q", "-b", branch, wt, "main");
    commit(wt, "work");
    run(wt, "push", "-q", "origin", branch);

    const pr = makePr({ headRefName: branch });
    const baseThread = makeThread({
      branch,
      worktreePath: wt,
      linkedPullRequestUrl: pr.url,
    });
    const ctx = makeDeps({ viewPr: async () => pr, threads: [baseThread] });

    await adoptJob(ctx, { repo, target: "#42", dependsOn: [] }, DEFAULT_CONFIG);

    const job = listJobs(db)[0]!;

    // A thread reporting the main repo as worktreePath must never overwrite job.worktreePath.
    await applyThread(ctx, job.key, { ...baseThread, worktreePath: repo });
    expect(getJob(db, job.key)?.worktreePath).toBe(wt);

    // Manual turn starts (done -> running) and finishes cleanly (running -> done) with no prior runs.
    await applyThread(ctx, job.key, { ...baseThread, status: "running", activeRunId: "run:2" });
    expect(getJob(db, job.key)?.state).toBe("running");

    await applyThread(ctx, job.key, {
      ...baseThread,
      status: "completed",
      activeRunId: null,
      latestRunId: "run:2",
    });
    expect(getJob(db, job.key)?.state).toBe("done");

    // Manual turn that errors transitions running -> failed instead of hanging in running.
    await applyThread(ctx, job.key, { ...baseThread, status: "running", activeRunId: "run:3" });
    await applyThread(ctx, job.key, {
      ...baseThread,
      status: "failed",
      activeRunId: null,
      latestRunId: "run:3",
      error: "boom",
    });
    expect(getJob(db, job.key)?.state).toBe("failed");
  });
});
