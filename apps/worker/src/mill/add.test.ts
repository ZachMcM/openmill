import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_CONFIG,
  worktreePath,
  type AddRequest,
  type AgentName,
  type Config,
} from "@openmill/core";
import {
  insertJob,
  insertRun,
  latestRun,
  listDependencies,
  listJobs,
  openDb,
  updateJob,
  type Db,
} from "@openmill/server/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ApiError } from "../http/errors.ts";
import { addBatch, addJob } from "./add.ts";
import { TEST_WORKER_ID, makeMillDeps, makeRunner } from "./test-helpers.ts";

const CONFIG: Config = { ...DEFAULT_CONFIG, runners: { rex: { agent: "claude" } } };

let db: Db;
const tempDirs: string[] = [];

beforeEach(() => {
  db = openDb(":memory:");
});

afterEach(() => {
  db.close();

  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop() as string, { recursive: true, force: true });
  }
});

function createRepo(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "openmill-add-")));

  tempDirs.push(dir);
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
  execFileSync("git", ["commit", "--allow-empty", "-m", "init", "-q"], { cwd: dir });

  return dir;
}

function promptReq(repo: string, overrides: Partial<AddRequest> = {}): AddRequest {
  return {
    repo,
    target: { kind: "prompt", text: "Do the work" },
    idSource: "explicit",
    dependsOn: [],
    interactive: false,
    force: false,
    ...overrides,
  };
}

function depEdgesById(): Array<[string, string]> {
  const jobs = listJobs(db);
  const byKey = new Map(jobs.map((job) => [job.key, job.id]));

  return listDependencies(db)
    .map(([jobKey, depKey]): [string, string] => [
      byKey.get(jobKey) as string,
      byKey.get(depKey) as string,
    ])
    .toSorted(([a1, b1], [a2, b2]) => a1.localeCompare(a2) || b1.localeCompare(b2));
}

describe("addBatch", () => {
  it("queues a stacked DAG regardless of job order and schedules once", async () => {
    const repo = createRepo();
    let schedules = 0;
    const ctx = makeMillDeps({
      db,
      onSchedule: () => {
        schedules += 1;
      },
    });

    const result = await addBatch(
      ctx,
      {
        jobs: [
          promptReq(repo, { id: "ui", dependsOn: ["api"] }),
          promptReq(repo, { id: "api", dependsOn: ["schema"] }),
          promptReq(repo, { id: "schema" }),
        ],
      },
      CONFIG,
    );

    expect(result.jobs).toEqual([
      { id: "ui", action: "added", runner: "rex", agent: "claude", dependsOn: ["api"] },
      { id: "api", action: "added", runner: "rex", agent: "claude", dependsOn: ["schema"] },
      { id: "schema", action: "added", runner: "rex", agent: "claude", dependsOn: [] },
    ]);
    expect(schedules).toBe(1);
    expect(depEdgesById()).toEqual([
      ["api", "schema"],
      ["ui", "api"],
    ]);
  });

  it("supports derived IDs referencing each other and disambiguates duplicate prompt slugs", async () => {
    const repo = createRepo();
    const ctx = makeMillDeps({ db });

    const result = await addBatch(
      ctx,
      {
        jobs: [
          {
            repo,
            id: "eng-140",
            idSource: "derived",
            target: { kind: "linear", url: "https://linear.app/acme/issue/ENG-140/session-store" },
            dependsOn: [],
            interactive: false,
            force: false,
          },
          {
            repo,
            id: "add-tests-login-api",
            idSource: "derived",
            target: { kind: "prompt", text: "Add tests for the login API" },
            dependsOn: ["eng-140"],
            interactive: false,
            force: false,
          },
          {
            repo,
            id: "add-tests-login-api",
            idSource: "derived",
            target: { kind: "prompt", text: "Add tests for the login API routes" },
            dependsOn: ["add-tests-login-api"],
            interactive: false,
            force: false,
          },
        ],
      },
      CONFIG,
    );

    expect(result.jobs).toEqual([
      { id: "eng-140", action: "added", runner: "rex", agent: "claude", dependsOn: [] },
      {
        id: "add-tests-login-api",
        action: "added",
        runner: "rex",
        agent: "claude",
        dependsOn: ["eng-140"],
      },
      {
        id: "add-tests-login-api-2",
        action: "added",
        runner: "rex",
        agent: "claude",
        dependsOn: ["add-tests-login-api"],
      },
    ]);
    expect(depEdgesById()).toEqual([
      ["add-tests-login-api", "eng-140"],
      ["add-tests-login-api-2", "add-tests-login-api"],
    ]);
  });

  it("stacks onto existing jobs and atomically rewires updated queued jobs", async () => {
    const repo = createRepo();
    const ctx = makeMillDeps({ db });

    await addJob(ctx, promptReq(repo, { id: "a" }), CONFIG);
    await addJob(ctx, promptReq(repo, { id: "b", dependsOn: ["a"] }), CONFIG);
    await addJob(ctx, promptReq(repo, { id: "c", dependsOn: ["a", "b"] }), CONFIG);

    // Removing b -> a while updating c -> [b] would fail if done one-by-one in the wrong order.
    const result = await addBatch(
      ctx,
      {
        jobs: [
          promptReq(repo, { id: "b", dependsOn: [] }),
          promptReq(repo, { id: "c", dependsOn: ["b"] }),
          promptReq(repo, { id: "d", dependsOn: ["c"] }),
        ],
      },
      CONFIG,
    );

    expect(result.jobs).toEqual([
      { id: "b", action: "updated", runner: "rex", agent: "claude", dependsOn: [] },
      { id: "c", action: "updated", runner: "rex", agent: "claude", dependsOn: ["b"] },
      { id: "d", action: "added", runner: "rex", agent: "claude", dependsOn: ["c"] },
    ]);
    expect(depEdgesById()).toEqual([
      ["c", "b"],
      ["d", "c"],
    ]);
  });

  it("writes nothing when DAG validation fails (unknown dep, cycle, or independent parents)", async () => {
    const repo = createRepo();
    let schedules = 0;
    const ctx = makeMillDeps({
      db,
      onSchedule: () => {
        schedules += 1;
      },
    });

    await expect(
      addBatch(
        ctx,
        {
          jobs: [
            promptReq(repo, { id: "valid-first" }),
            promptReq(repo, { id: "broken", dependsOn: ["missing"] }),
          ],
        },
        CONFIG,
      ),
    ).rejects.toThrow(/unknown job missing/);

    await expect(
      addBatch(
        ctx,
        {
          jobs: [
            promptReq(repo, { id: "a", dependsOn: ["b"] }),
            promptReq(repo, { id: "b", dependsOn: ["a"] }),
          ],
        },
        CONFIG,
      ),
    ).rejects.toThrow(/dependency cycle/);

    await expect(
      addBatch(
        ctx,
        {
          jobs: [
            promptReq(repo, { id: "a" }),
            promptReq(repo, { id: "b" }),
            promptReq(repo, { id: "c", dependsOn: ["a", "b"] }),
          ],
        },
        CONFIG,
      ),
    ).rejects.toThrow(/ancestor chain/);

    expect(listJobs(db)).toEqual([]);
    expect(schedules).toBe(0);
  });

  it("detects cycles involving existing jobs without mutating the DB", async () => {
    const repo = createRepo();
    const ctx = makeMillDeps({ db });

    await addJob(ctx, promptReq(repo, { id: "a" }), CONFIG);
    await addJob(ctx, promptReq(repo, { id: "b", dependsOn: ["a"] }), CONFIG);

    await expect(
      addBatch(
        ctx,
        {
          jobs: [
            promptReq(repo, { id: "new-job" }),
            promptReq(repo, { id: "a", dependsOn: ["b"] }),
          ],
        },
        CONFIG,
      ),
    ).rejects.toThrow(/dependency cycle/);

    expect(listJobs(db).map((job) => job.id)).toEqual(["a", "b"]);
    expect(depEdgesById()).toEqual([["b", "a"]]);
  });

  it("rolls back completely on already-started conflict or invalid model options, without ending runs", async () => {
    const repo = createRepo();
    const ctx = makeMillDeps({ db });
    const running = insertJob(db, {
      id: "running-1",
      repoId: repo,
      repoPath: repo,
      targetKind: "prompt",
      targetRef: "already running",
      branchName: "openmill/running-1",
      worktreePath: "/tmp/wt-running-1",
      runner: "rex",
      workerId: TEST_WORKER_ID,
      state: "running",
      threadId: "t-1",
    });
    const run = insertRun(db, {
      jobKey: running.key,
      kind: "feature",
      threadId: "t-1",
    });

    // Job 0 wants force re-queue of running-1, but Job 1 fails conflict check -> running-1's run stays open.
    const started2 = insertJob(db, {
      id: "running-2",
      repoId: repo,
      repoPath: repo,
      targetKind: "prompt",
      targetRef: "also running",
      branchName: "openmill/running-2",
      worktreePath: "/tmp/wt-running-2",
      runner: "rex",
      workerId: TEST_WORKER_ID,
      state: "running",
      threadId: "t-2",
    });

    await expect(
      addBatch(
        ctx,
        {
          jobs: [
            promptReq(repo, { id: "running-1", force: true }),
            promptReq(repo, { id: "brand-new" }),
            promptReq(repo, { id: "running-2", force: false }),
          ],
        },
        CONFIG,
      ),
    ).rejects.toThrow(ApiError);

    expect(listJobs(db).map((job) => job.id)).toEqual(["running-1", "running-2"]);
    expect(latestRun(db, running.key)?.id).toBe(run.id);
    expect(latestRun(db, running.key)?.endedAt).toBeNull();

    // An agent openmill can't run also leaves DB untouched.
    await expect(
      addBatch(
        ctx,
        {
          jobs: [
            promptReq(repo, { id: "brand-new" }),
            { ...promptReq(repo, { id: "bad-opts" }), agent: "claudeAgent" as AgentName },
          ],
        },
        CONFIG,
      ),
    ).rejects.toThrow(/bad-opts.*can't run the agent "claudeAgent"/);

    expect(listJobs(db).map((job) => job.id)).toEqual(["running-1", "running-2"]);

    // --force also starts over a job that is waiting for a push.
    updateJob(db, started2.key, { state: "awaiting_push" });

    // With force: true on both, running-1's active run is ended and all jobs succeed.
    const forced = await addBatch(
      ctx,
      {
        jobs: [
          promptReq(repo, { id: "running-1", force: true }),
          promptReq(repo, { id: "running-2", force: true, dependsOn: ["running-1"] }),
        ],
      },
      CONFIG,
    );

    expect(forced.jobs).toEqual([
      { id: "running-1", action: "requeued", runner: "rex", agent: "claude", dependsOn: [] },
      {
        id: "running-2",
        action: "requeued",
        runner: "rex",
        agent: "claude",
        dependsOn: ["running-1"],
      },
    ]);
    expect(latestRun(db, running.key)?.endedAt).not.toBeNull();
    expect(listJobs(db).find((job) => job.key === started2.key)?.state).toBe("queued");
  });

  it("rejects duplicate explicit IDs and duplicate derived issue targets in one batch", async () => {
    const repo = createRepo();
    const ctx = makeMillDeps({ db });

    await expect(
      addBatch(
        ctx,
        {
          jobs: [promptReq(repo, { id: "dup" }), promptReq(repo, { id: "dup" })],
        },
        CONFIG,
      ),
    ).rejects.toThrow(/duplicate job id "dup"/);

    await expect(
      addBatch(
        ctx,
        {
          jobs: [
            {
              repo,
              id: "eng-140",
              idSource: "derived",
              target: { kind: "linear", url: "https://linear.app/acme/issue/ENG-140/one" },
              dependsOn: [],
              interactive: false,
              force: false,
            },
            {
              repo,
              id: "eng-140",
              idSource: "derived",
              target: { kind: "linear", url: "https://linear.app/acme/issue/ENG-140/two" },
              dependsOn: [],
              interactive: false,
              force: false,
            },
          ],
        },
        CONFIG,
      ),
    ).rejects.toThrow(/duplicate target for eng-140/);

    await expect(
      addBatch(
        ctx,
        {
          jobs: [
            {
              repo,
              id: "gh-123",
              idSource: "derived",
              target: { kind: "github", url: "https://github.com/Acme/App/issues/123" },
              dependsOn: [],
              interactive: false,
              force: false,
            },
            {
              repo,
              id: "gh-123",
              idSource: "derived",
              target: { kind: "github", url: "https://www.github.com/acme/app/issues/123" },
              dependsOn: [],
              interactive: false,
              force: false,
            },
          ],
        },
        CONFIG,
      ),
    ).rejects.toThrow(/duplicate target for gh-123/);

    expect(listJobs(db)).toEqual([]);
  });

  it("supports multi-repo batches while isolating dependency graphs per repo", async () => {
    const repoA = createRepo();
    const repoB = createRepo();
    const ctx = makeMillDeps({ db });

    // Cross-repo dependency should fail and write nothing to either repo.
    await expect(
      addBatch(
        ctx,
        {
          jobs: [
            promptReq(repoA, { id: "shared-id" }),
            promptReq(repoB, { id: "child", dependsOn: ["shared-id"] }),
          ],
        },
        CONFIG,
      ),
    ).rejects.toThrow(/unknown job shared-id/);

    expect(listJobs(db)).toEqual([]);

    // Same ID in two different repos is allowed.
    const result = await addBatch(
      ctx,
      {
        jobs: [
          promptReq(repoA, { id: "shared-id" }),
          promptReq(repoB, { id: "shared-id" }),
          promptReq(repoB, { id: "child", dependsOn: ["shared-id"] }),
        ],
      },
      CONFIG,
    );

    expect(result.jobs).toEqual([
      { id: "shared-id", action: "added", runner: "rex", agent: "claude", dependsOn: [] },
      { id: "shared-id", action: "added", runner: "rex", agent: "claude", dependsOn: [] },
      { id: "child", action: "added", runner: "rex", agent: "claude", dependsOn: ["shared-id"] },
    ]);
    expect(listJobs(db)).toHaveLength(3);
  });

  it("stamps the configured runner and agent and keeps them on a queued job", async () => {
    const repo = createRepo();
    const ctx = makeMillDeps({ db });
    const stored = () => listJobs(db)[0];

    await expect(addJob(ctx, promptReq(repo, { id: "job" }), DEFAULT_CONFIG)).rejects.toMatchObject(
      { status: 400, message: expect.stringContaining("Rex needs an agent") },
    );
    expect(listJobs(db)).toEqual([]);

    const codex: Config = { ...DEFAULT_CONFIG, runners: { rex: { agent: "codex" } } };

    await addJob(ctx, promptReq(repo, { id: "job", effort: "high" }), codex);
    expect(stored()).toMatchObject({ runner: "rex", agent: "codex", model: null });

    await addJob(ctx, promptReq(repo, { id: "job" }), CONFIG);
    expect(stored()).toMatchObject({ runner: "rex", agent: "codex", effort: "high" });

    updateJob(db, stored()?.key as number, {
      state: "failed",
      threadId: "block-1",
      sessionLabel: "openmill / repo/job",
      agentSessionId: "session-1",
    });
    await addJob(ctx, promptReq(repo, { id: "job", force: true }), CONFIG);
    expect(stored()).toMatchObject({
      runner: "rex",
      agent: "claude",
      effort: null,
      threadId: null,
      sessionLabel: null,
      agentSessionId: null,
    });
  });

  it("uses the repo's settings over the global ones and saves the caller's Rex session", async () => {
    const [app, other] = [createRepo(), createRepo()];
    const ctx = makeMillDeps({
      db,
      runners: { rex: makeRunner({ callerSessionId: async (block) => `session of ${block}` }) },
    });
    const config: Config = {
      ...DEFAULT_CONFIG,
      runners: { rex: { agent: "codex" } },
      repos: { [app]: { runners: { rex: { agent: "claude", model: "opus", effort: "high" } } } },
    };

    await addBatch(
      ctx,
      {
        rexBlock: "block-1",
        jobs: [promptReq(app, { id: "repo" }), promptReq(other, { id: "global" })],
      },
      config,
    );

    const rex = { runner: "rex", rexSessionId: "session of block-1" };

    expect(listJobs(db).toSorted((x, y) => x.id.localeCompare(y.id))).toMatchObject([
      { ...rex, id: "global", agent: "codex", model: null, effort: null },
      { ...rex, id: "repo", agent: "claude", model: "opus", effort: "high" },
    ]);
  });

  it("moves an unstarted T3 Code job to the config's settings when it's added again", async () => {
    const repo = createRepo();
    const ctx = makeMillDeps({ db });

    insertJob(db, {
      id: "job",
      repoId: repo,
      repoPath: repo,
      targetKind: "prompt",
      targetRef: "Do the work",
      branchName: "openmill/job",
      worktreePath: join(repo, "old"),
      runner: "t3",
      workerId: TEST_WORKER_ID,
      agent: "claudeAgent",
      model: "anthropic/opus",
      effort: "high",
    });
    await addJob(ctx, promptReq(repo, { id: "job" }), CONFIG);

    expect(listJobs(db)).toMatchObject([
      { runner: "rex", agent: "claude", model: null, effort: null },
    ]);
  });

  it("applies batch defaults between the repo's config and each job", async () => {
    const repo = createRepo();
    const ctx = makeMillDeps({ db });
    const config: Config = {
      ...DEFAULT_CONFIG,
      runners: { rex: { model: "global" } },
      repos: { [repo]: { runners: { rex: { agent: "claude", model: "opus", effort: "high" } } } },
    };

    await addBatch(
      ctx,
      {
        defaults: [{ agent: "claude", model: "sonnet" }, { effort: "low" }],
        jobs: [
          promptReq(repo, { id: "inherits" }),
          promptReq(repo, { id: "same-runner", runner: "rex" }),
          promptReq(repo, { id: "other-agent", agent: "codex" }),
          promptReq(repo, { id: "cleared", model: null }),
        ],
      },
      config,
    );

    const settings = listJobs(db).map((job) => [
      job.id,
      [job.runner, job.agent, job.model, job.effort],
    ]);

    expect(Object.fromEntries(settings)).toEqual({
      inherits: ["rex", "claude", "sonnet", "low"],
      "same-runner": ["rex", "claude", "sonnet", "low"],
      "other-agent": ["rex", "codex", null, null],
      cleared: ["rex", "claude", null, "low"],
    });
  });

  it("doesn't fill a queued job's cleared settings from the config when it's added again", async () => {
    const repo = createRepo();
    const ctx = makeMillDeps({ db });
    const config: Config = {
      ...DEFAULT_CONFIG,
      runners: { rex: { agent: "claude", model: "opus", effort: "high" } },
    };

    await addJob(ctx, promptReq(repo, { id: "job", model: null }), config);
    await addJob(ctx, promptReq(repo, { id: "job" }), config);

    expect(listJobs(db)).toMatchObject([{ agent: "claude", model: null, effort: "high" }]);
  });

  it("drops saved settings that belong to the agent a queued job leaves", async () => {
    const repo = createRepo();
    const ctx = makeMillDeps({ db });
    const stored = () => listJobs(db)[0];
    const add = (overrides: Partial<AddRequest>) =>
      addJob(ctx, promptReq(repo, { id: "job", ...overrides }), DEFAULT_CONFIG);

    await add({ runner: "rex", agent: "claude", model: "opus", effort: "high" });
    await add({ agent: "codex" });
    expect(stored()).toMatchObject({ runner: "rex", agent: "codex", model: null, effort: null });
  });

  it("stamps canonical repoId and worker identity on inserted jobs", async () => {
    const repo = createRepo();

    execFileSync("git", ["remote", "add", "origin", "https://github.com/Acme/App.git"], {
      cwd: repo,
    });

    const ctx = makeMillDeps({ db, workerId: "worker-uuid-1" });

    await addJob(ctx, promptReq(repo, { id: "auth" }), { ...CONFIG, workerName: "studio" });

    expect(listJobs(db)[0]).toMatchObject({
      id: "auth",
      repoId: "github.com/acme/app",
      repoPath: repo,
      workerId: "worker-uuid-1",
      workerName: "studio",
    });
  });

  it("retains the stored repoPath and worktreePath when force-requeuing from another clone", async () => {
    const cloneA = createRepo();
    const cloneB = createRepo();

    for (const repo of [cloneA, cloneB]) {
      execFileSync("git", ["remote", "add", "origin", "https://github.com/Acme/App.git"], {
        cwd: repo,
      });
    }

    const ctx = makeMillDeps({ db });

    await addJob(ctx, promptReq(cloneA, { id: "auth" }), CONFIG);

    const before = listJobs(db)[0]!;

    updateJob(db, before.key, { state: "failed" });
    await addJob(ctx, promptReq(cloneB, { id: "auth", force: true }), CONFIG);

    expect(listJobs(db)[0]).toMatchObject({
      repoId: "github.com/acme/app",
      repoPath: cloneA,
      worktreePath: before.worktreePath,
      state: "queued",
    });
  });

  it("avoids worktree and ID collisions with un-upgraded legacy rows on the same checkout", async () => {
    const repo = createRepo();

    execFileSync("git", ["remote", "add", "origin", "https://github.com/Acme/App.git"], {
      cwd: repo,
    });

    const ctx = makeMillDeps({ db });
    const legacyWorktree = worktreePath(ctx.paths, repo, "auth");

    insertJob(db, {
      id: "auth",
      repoId: repo,
      repoPath: repo,
      targetKind: "prompt",
      targetRef: "legacy auth",
      branchName: "openmill/auth",
      worktreePath: legacyWorktree,
      runner: "rex",
      state: "running",
    });

    expect(
      (
        await ctx.state.client().jobs.suggestId({
          repoId: "github.com/acme/app",
          repoPath: repo,
          target: { kind: "prompt", text: "auth" },
          existingBranchIds: [],
        })
      ).id,
    ).toBe("auth-2");

    const derived = await addJob(
      ctx,
      promptReq(repo, {
        id: undefined,
        idSource: "derived",
        target: { kind: "prompt", text: "auth" },
      }),
      CONFIG,
    );

    expect(derived.id).toBe("auth-2");

    await expect(addJob(ctx, promptReq(repo, { id: "auth" }), CONFIG)).rejects.toMatchObject({
      status: 409,
    });
    await expect(
      addJob(ctx, promptReq(repo, { id: "auth", force: true }), CONFIG),
    ).rejects.toMatchObject({ status: 409 });
  });

  it("refuses to requeue or depend on another clone's canonical row when this clone has a competing legacy row", async () => {
    const cloneA = createRepo();
    const cloneB = createRepo();

    for (const repo of [cloneA, cloneB]) {
      execFileSync("git", ["remote", "add", "origin", "https://github.com/Acme/App.git"], {
        cwd: repo,
      });
    }

    const ctx = makeMillDeps({ db });
    const legacyA = insertJob(db, {
      id: "parent",
      repoId: cloneA,
      repoPath: cloneA,
      targetKind: "prompt",
      targetRef: "legacy on A",
      branchName: "openmill/parent",
      worktreePath: worktreePath(ctx.paths, cloneA, "parent"),
      runner: "rex",
      state: "closed",
    });
    const canonicalB = insertJob(db, {
      id: "parent",
      repoId: "github.com/acme/app",
      repoPath: cloneB,
      targetKind: "prompt",
      targetRef: "active on B",
      branchName: "openmill/parent",
      worktreePath: worktreePath(ctx.paths, cloneB, "parent"),
      runner: "rex",
      state: "done",
    });

    await expect(
      addJob(ctx, promptReq(cloneA, { id: "parent", force: true }), CONFIG),
    ).rejects.toMatchObject({ status: 409 });
    await expect(
      addJob(ctx, promptReq(cloneA, { id: "child", dependsOn: ["parent"] }), CONFIG),
    ).rejects.toMatchObject({ status: 409 });

    expect(listJobs(db).find((job) => job.key === canonicalB.key)).toMatchObject({
      targetRef: "active on B",
      state: "done",
    });
    expect(listJobs(db).find((job) => job.key === legacyA.key)?.state).toBe("closed");
  });
});
