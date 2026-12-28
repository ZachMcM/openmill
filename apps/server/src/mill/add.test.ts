import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_CONFIG, resolvePaths, type AddRequest, type Config } from "@openmill/core";
import {
  insertJob,
  insertRun,
  latestRun,
  listDependencies,
  listJobs,
  openDb,
  updateJob,
  type Db,
} from "@openmill/db";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { GitHub } from "../github/client.ts";
import { ApiError } from "../http/validate.ts";
import type { Runner } from "../runner/types.ts";
import { addBatch, addJob } from "./add.ts";
import { resolveRunnerSettings } from "./runner-settings.ts";
import type { MillContext } from "./context.ts";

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

function makeContext(onSchedule = () => {}): MillContext {
  const github: GitHub = {
    findPr: async () => undefined,
    findOpenPr: async () => undefined,
    viewPr: async () => {
      throw new Error("unexpected viewPr");
    },
    graphql: async () => {
      throw new Error("unexpected graphql");
    },
    graphqlResetAt: async () => {
      throw new Error("unexpected graphqlResetAt");
    },
    editPrBase: async () => {},
    token: async () => {
      throw new Error("unexpected token");
    },
  };
  const runner: Runner = {
    displayName: "T3 Code",
    ready: async () => ({ ok: true }),
    start: async () => {
      throw new Error("unexpected start");
    },
    send: async () => {
      throw new Error("unexpected send");
    },
    list: async () => [],
    show: async () => undefined,
    open: async () => ({}),
  };

  return {
    db,
    paths: resolvePaths(),
    runners: { t3: runner },
    github,
    log: () => {},
    debug: () => {},
    notifier: () => {},
    preparing: new Set(),
    launches: new Set(),
    followups: new Set(),
    staleHeads: new Map(),
    schedule: onSchedule,
    emitChange: () => {},
    refresh: async () => undefined,
    wakeThreads: () => {},
  };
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

describe("resolveRunnerSettings", () => {
  const none = { provider: null, model: null, effort: null };
  const config = { ...DEFAULT_CONFIG, agent: "claude" as const };

  it.each([
    [{}, true],
    [{ model: "gpt" }, true],
    [{ provider: "claudeAgent", model: "opus", effort: "high" }, true],
    [{ provider: "claudeAgent" }, false],
    [{ effort: "high" }, false],
    [{ model: "opus", effort: "high" }, false],
  ])("on T3 Code, accepts %o: %s", (overrides, ok) => {
    const settings = { runner: "t3" as const, ...none, ...overrides };

    expect(resolveRunnerSettings(config, settings)).toMatchObject(
      ok ? { ok, value: settings } : { ok },
    );
  });

  it.each([
    [{}, "claude"],
    [{ provider: "codex" }, "codex"],
    [{ model: "opus" }, "claude"],
    [{ effort: "high" }, "claude"],
  ])("on Rex, runs %o with %s", (overrides, provider) => {
    const settings = { runner: "rex" as const, ...none, ...overrides };

    expect(resolveRunnerSettings(config, settings)).toEqual({
      ok: true,
      value: { ...settings, provider },
    });
  });

  it("on Rex, names the supported agents when it rejects one", () => {
    expect(
      resolveRunnerSettings(config, { runner: "rex", ...none, provider: "claudeAgent" }),
    ).toEqual({ ok: false, error: expect.stringMatching(/"claudeAgent".*claude, codex/) });
  });
});

describe("addBatch", () => {
  it("queues a stacked DAG regardless of job order and schedules once", async () => {
    const repo = createRepo();
    let schedules = 0;
    const ctx = makeContext(() => {
      schedules += 1;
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
      DEFAULT_CONFIG,
    );

    expect(result.jobs).toEqual([
      { id: "ui", action: "added", runner: "t3", dependsOn: ["api"] },
      { id: "api", action: "added", runner: "t3", dependsOn: ["schema"] },
      { id: "schema", action: "added", runner: "t3", dependsOn: [] },
    ]);
    expect(schedules).toBe(1);
    expect(depEdgesById()).toEqual([
      ["api", "schema"],
      ["ui", "api"],
    ]);
  });

  it("supports derived IDs referencing each other and disambiguates duplicate prompt slugs", async () => {
    const repo = createRepo();
    const ctx = makeContext();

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
      DEFAULT_CONFIG,
    );

    expect(result.jobs).toEqual([
      { id: "eng-140", action: "added", runner: "t3", dependsOn: [] },
      { id: "add-tests-login-api", action: "added", runner: "t3", dependsOn: ["eng-140"] },
      {
        id: "add-tests-login-api-2",
        action: "added",
        runner: "t3",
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
    const ctx = makeContext();

    await addJob(ctx, promptReq(repo, { id: "a" }), DEFAULT_CONFIG);
    await addJob(ctx, promptReq(repo, { id: "b", dependsOn: ["a"] }), DEFAULT_CONFIG);
    await addJob(ctx, promptReq(repo, { id: "c", dependsOn: ["a", "b"] }), DEFAULT_CONFIG);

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
      DEFAULT_CONFIG,
    );

    expect(result.jobs).toEqual([
      { id: "b", action: "updated", runner: "t3", dependsOn: [] },
      { id: "c", action: "updated", runner: "t3", dependsOn: ["b"] },
      { id: "d", action: "added", runner: "t3", dependsOn: ["c"] },
    ]);
    expect(depEdgesById()).toEqual([
      ["c", "b"],
      ["d", "c"],
    ]);
  });

  it("writes nothing when DAG validation fails (unknown dep, cycle, or independent parents)", async () => {
    const repo = createRepo();
    let schedules = 0;
    const ctx = makeContext(() => {
      schedules += 1;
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
        DEFAULT_CONFIG,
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
        DEFAULT_CONFIG,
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
        DEFAULT_CONFIG,
      ),
    ).rejects.toThrow(/ancestor chain/);

    expect(listJobs(db)).toEqual([]);
    expect(schedules).toBe(0);
  });

  it("detects cycles involving existing jobs without mutating the DB", async () => {
    const repo = createRepo();
    const ctx = makeContext();

    await addJob(ctx, promptReq(repo, { id: "a" }), DEFAULT_CONFIG);
    await addJob(ctx, promptReq(repo, { id: "b", dependsOn: ["a"] }), DEFAULT_CONFIG);

    await expect(
      addBatch(
        ctx,
        {
          jobs: [
            promptReq(repo, { id: "new-job" }),
            promptReq(repo, { id: "a", dependsOn: ["b"] }),
          ],
        },
        DEFAULT_CONFIG,
      ),
    ).rejects.toThrow(/dependency cycle/);

    expect(listJobs(db).map((job) => job.id)).toEqual(["a", "b"]);
    expect(depEdgesById()).toEqual([["b", "a"]]);
  });

  it("rolls back completely on already-started conflict or invalid model options, without ending runs", async () => {
    const repo = createRepo();
    const ctx = makeContext();
    const running = insertJob(db, {
      id: "running-1",
      repoPath: repo,
      targetKind: "prompt",
      targetRef: "already running",
      branchName: "openmill/running-1",
      worktreePath: "/tmp/wt-running-1",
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
      repoPath: repo,
      targetKind: "prompt",
      targetRef: "also running",
      branchName: "openmill/running-2",
      worktreePath: "/tmp/wt-running-2",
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
        DEFAULT_CONFIG,
      ),
    ).rejects.toThrow(ApiError);

    expect(listJobs(db).map((job) => job.id)).toEqual(["running-1", "running-2"]);
    expect(latestRun(db, running.key)?.id).toBe(run.id);
    expect(latestRun(db, running.key)?.endedAt).toBeNull();

    // Invalid provider without model also leaves DB untouched.
    await expect(
      addBatch(
        ctx,
        {
          jobs: [
            promptReq(repo, { id: "brand-new" }),
            promptReq(repo, { id: "bad-opts", provider: "claudeAgent" }),
          ],
        },
        DEFAULT_CONFIG,
      ),
    ).rejects.toThrow(/--provider requires --model/);

    expect(listJobs(db).map((job) => job.id)).toEqual(["running-1", "running-2"]);

    // With force: true on both, running-1's active run is ended and all jobs succeed.
    const forced = await addBatch(
      ctx,
      {
        jobs: [
          promptReq(repo, { id: "running-1", force: true }),
          promptReq(repo, { id: "running-2", force: true, dependsOn: ["running-1"] }),
        ],
      },
      DEFAULT_CONFIG,
    );

    expect(forced.jobs).toEqual([
      { id: "running-1", action: "requeued", runner: "t3", dependsOn: [] },
      { id: "running-2", action: "requeued", runner: "t3", dependsOn: ["running-1"] },
    ]);
    expect(latestRun(db, running.key)?.endedAt).not.toBeNull();
    expect(listJobs(db).find((job) => job.key === started2.key)?.state).toBe("queued");
  });

  it("rejects duplicate explicit IDs and duplicate derived issue targets in one batch", async () => {
    const repo = createRepo();
    const ctx = makeContext();

    await expect(
      addBatch(
        ctx,
        {
          jobs: [promptReq(repo, { id: "dup" }), promptReq(repo, { id: "dup" })],
        },
        DEFAULT_CONFIG,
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
        DEFAULT_CONFIG,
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
        DEFAULT_CONFIG,
      ),
    ).rejects.toThrow(/duplicate target for gh-123/);

    expect(listJobs(db)).toEqual([]);
  });

  it("supports multi-repo batches while isolating dependency graphs per repo", async () => {
    const repoA = createRepo();
    const repoB = createRepo();
    const ctx = makeContext();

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
        DEFAULT_CONFIG,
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
      DEFAULT_CONFIG,
    );

    expect(result.jobs).toEqual([
      { id: "shared-id", action: "added", runner: "t3", dependsOn: [] },
      { id: "shared-id", action: "added", runner: "t3", dependsOn: [] },
      { id: "child", action: "added", runner: "t3", dependsOn: ["shared-id"] },
    ]);
    expect(listJobs(db)).toHaveLength(3);
  });

  it("stamps the configured runner and agent and keeps them on a queued job", async () => {
    const repo = createRepo();
    const ctx = makeContext();
    const stored = () => listJobs(db)[0];

    const rex: Config = { ...DEFAULT_CONFIG, runner: "rex" };

    await expect(addJob(ctx, promptReq(repo, { id: "job" }), rex)).rejects.toMatchObject({
      status: 400,
      message: expect.stringContaining("no agent"),
    });
    expect(listJobs(db)).toEqual([]);

    const rexCodex: Config = { ...DEFAULT_CONFIG, runner: "rex", agent: "codex" };

    await addJob(ctx, promptReq(repo, { id: "job", effort: "high" }), rexCodex);
    expect(stored()).toMatchObject({ runner: "rex", provider: "codex", model: null });

    const t3Claude: Config = { ...DEFAULT_CONFIG, agent: "claude" };

    await addJob(ctx, promptReq(repo, { id: "job" }), t3Claude);
    expect(stored()).toMatchObject({ runner: "rex", provider: "codex", effort: "high" });

    updateJob(db, stored()?.key as number, {
      state: "failed",
      threadId: "block-1",
      agentSessionId: "session-1",
    });
    await expect(
      addJob(ctx, promptReq(repo, { id: "job", force: true, provider: "codex" }), t3Claude),
    ).rejects.toThrow(/--provider requires --model/);

    await addJob(ctx, promptReq(repo, { id: "job", force: true }), t3Claude);
    expect(stored()).toMatchObject({
      runner: "t3",
      provider: null,
      effort: null,
      threadId: null,
      agentSessionId: null,
    });
  });
});
