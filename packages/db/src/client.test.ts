import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, test } from "vitest";
import { openDb, type Db } from "./client.ts";
import { drizzleMigrations } from "./drizzle-legacy.ts";
import { migrations } from "./migrations.ts";
import {
  backfillJobMetadata,
  findJob,
  getJob,
  getObservation,
  insertJob,
  insertRun,
  latestRun,
  listDependencies,
  listJobs,
  listRuns,
  setPrTitle,
  setSessionLabel,
  updateJob,
} from "./queries.ts";

let dir: string;
let db: Db | undefined;

const job = {
  id: "a",
  repoId: "/repo",
  repoPath: "/repo",
  targetKind: "file" as const,
  targetRef: "a.md",
  branchName: "openmill/a",
  worktreePath: "/worktrees/a",
  runner: "rex" as const,
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "openmill-db-"));
});

afterEach(() => {
  db?.close();
  db = undefined;
  rmSync(dir, { recursive: true, force: true });
});

function userVersion(database: Db): number {
  return Number(database.$client.prepare("PRAGMA user_version").get()?.user_version);
}

test("migrates a new database and keeps its data when reopened", () => {
  const path = join(dir, "openmill.db");

  db = openDb(path);

  expect(userVersion(db)).toBe(migrations.length);
  expect(db.$client.prepare("PRAGMA journal_mode").get()?.journal_mode).toBe("wal");
  expect(db.$client.prepare("PRAGMA foreign_keys").get()?.foreign_keys).toBe(1);

  insertJob(db, job);
  db.close();
  db = openDb(path);

  expect(userVersion(db)).toBe(migrations.length);
  expect(listJobs(db).map((row) => row.id)).toEqual(["a"]);
});

test("rolls back a transaction that throws", () => {
  db = openDb(join(dir, "openmill.db"));
  const open = db;

  expect(() =>
    open.transaction((tx) => {
      insertJob(tx, job);
      throw new Error("boom");
    }),
  ).toThrow("boom");
  expect(listJobs(open)).toEqual([]);

  const inserted = open.transaction((tx) => insertJob(tx, job));

  expect(listJobs(open)).toEqual([inserted]);
});

test("adopts a database left partway through the Drizzle migrations", () => {
  const path = join(dir, "openmill.db");
  const legacy = new DatabaseSync(path);

  legacy.exec(drizzleMigrations[0] ?? "");
  legacy.exec(`
    CREATE TABLE __drizzle_migrations (id INTEGER PRIMARY KEY, hash text NOT NULL, created_at numeric);
    INSERT INTO __drizzle_migrations (hash, created_at) VALUES ('init', 0);
    INSERT INTO jobs (id, repoPath, docPath, docSnapshot, branchName, worktreePath, harness)
      VALUES ('a', '/repo', 'a.md', '# A', 'openmill/a', '/worktrees/a', 'claude');
  `);
  legacy.close();

  db = openDb(path);

  expect(userVersion(db)).toBe(migrations.length);
  expect(getJob(db, 1)).toMatchObject({
    id: "a",
    targetKind: "file",
    targetRef: "a.md",
    interactive: false,
    threadId: null,
  });
  expect(insertJob(db, { ...job, id: "b", threadId: "t-b" }).threadId).toBe("t-b");
  expect(
    db.$client.prepare("SELECT name FROM sqlite_master WHERE name = '__drizzle_migrations'").get(),
  ).toBeUndefined();
});

test("migrates a v1 database to latest and keeps its jobs and runs", () => {
  const path = join(dir, "openmill.db");
  const v1 = new DatabaseSync(path);

  v1.exec(migrations[0] ?? "");
  v1.exec(`
    PRAGMA user_version = 1;
    INSERT INTO jobs (id, repoPath, docPath, docSnapshot, branchName, worktreePath, agent, terminal, sessionId)
      VALUES ('a', '/repo', 'a.md', '# A', 'openmill/a', '/worktrees/a', 'claude', 'rex', 's1');
    INSERT INTO runs (jobKey, agent, effort, blockId, busy) VALUES (1, 'claude', 'high', 'b1', 1);
  `);
  v1.close();

  db = openDb(path);

  const columns = (table: string) =>
    db?.$client
      .prepare(`SELECT name FROM pragma_table_info('${table}')`)
      .all()
      .map((row) => row.name);

  expect(userVersion(db)).toBe(migrations.length);
  expect(columns("jobs")).toEqual(
    expect.arrayContaining([
      "agent",
      "threadId",
      "threadLink",
      "targetKind",
      "targetRef",
      "interactive",
    ]),
  );
  expect(columns("jobs")).not.toEqual(expect.arrayContaining(["provider"]));
  expect(columns("runs")).toEqual(expect.arrayContaining(["agent", "threadId", "runnerRunId"]));
  expect(columns("runs")).not.toEqual(expect.arrayContaining(["blockId"]));
  expect(getJob(db, 1)).toMatchObject({
    id: "a",
    targetKind: "file",
    targetRef: "a.md",
    interactive: false,
    agent: null,
    threadId: null,
  });

  updateJob(db, 1, { agent: "codex", threadId: "t-1", threadLink: "https://t3/t-1" });
  expect(getJob(db, 1)).toMatchObject({
    agent: "codex",
    threadId: "t-1",
    threadLink: "https://t3/t-1",
  });
  expect(latestRun(db, 1)).toMatchObject({ effort: "high", threadId: null, runnerRunId: null });
});

test("migrates a v2 database and preserves docPath as targetRef", () => {
  const path = join(dir, "openmill.db");
  const v2 = new DatabaseSync(path);

  v2.exec(migrations[0] ?? "");
  v2.exec(migrations[1] ?? "");
  v2.exec(`
    PRAGMA user_version = 2;
    INSERT INTO jobs (id, repoPath, docPath, docSnapshot, projectSnapshot, branchName, worktreePath)
      VALUES ('auth', '/repo', '/repo/docs/auth.md', '# Auth', '# Project', 'openmill/auth', '/worktrees/auth');
  `);
  v2.close();

  db = openDb(path);

  const columns = db.$client
    .prepare("SELECT name FROM pragma_table_info('jobs')")
    .all()
    .map((row) => row.name);

  expect(userVersion(db)).toBe(migrations.length);
  expect(columns).toEqual(expect.arrayContaining(["targetKind", "targetRef", "interactive"]));
  expect(columns).not.toContain("docPath");
  expect(columns).not.toContain("docSnapshot");
  expect(columns).not.toContain("projectSnapshot");
  expect(getJob(db, 1)).toMatchObject({
    id: "auth",
    targetKind: "file",
    targetRef: "/repo/docs/auth.md",
    interactive: false,
  });
});

test("migrates a v3 PR observation with no held threads", () => {
  const path = join(dir, "openmill.db");
  const v3 = new DatabaseSync(path);

  for (const migration of migrations.slice(0, 3)) {
    v3.exec(migration);
  }

  v3.exec(`
    PRAGMA user_version = 3;
    INSERT INTO jobs (id, repoPath, branchName, worktreePath)
      VALUES ('auth', '/repo', 'openmill/auth', '/worktrees/auth');
    INSERT INTO pr_observations (jobKey, prUrl, polledAt, state, headSha, checks, unresolvedThreads)
      VALUES (1, 'https://example.com/pr/1', 0, 'OPEN', 'abc', '{"state":null,"checks":[]}', '["t1"]');
  `);
  v3.close();

  db = openDb(path);

  expect(getObservation(db, 1)).toMatchObject({ unresolvedThreads: ["t1"], heldThreads: [] });
});

test("migrates a v4 database so runs.effort is nullable and preserves existing runs", () => {
  const path = join(dir, "openmill.db");
  const v4 = new DatabaseSync(path);

  for (const migration of migrations.slice(0, 4)) {
    v4.exec(migration);
  }

  v4.exec(`
    PRAGMA user_version = 4;
    INSERT INTO jobs (id, repoPath, branchName, worktreePath)
      VALUES ('auth', '/repo', 'openmill/auth', '/worktrees/auth');
    INSERT INTO runs (jobKey, provider, model, effort, threadId, t3RunId)
      VALUES (1, 'codex', 'gpt-5', 'high', 't-1', 'r-1');
  `);
  v4.close();

  db = openDb(path);

  expect(userVersion(db)).toBe(migrations.length);
  expect(latestRun(db, 1)).toMatchObject({
    agent: "codex",
    model: "gpt-5",
    effort: "high",
    threadId: "t-1",
    runnerRunId: "r-1",
  });

  const next = insertRun(db, { jobKey: 1 });

  expect(next).toMatchObject({ agent: null, model: null, effort: null });
});

test("migrates a v5 database so existing jobs run on T3 Code and keep their runs", () => {
  const path = join(dir, "openmill.db");
  const v5 = new DatabaseSync(path);

  for (const migration of migrations.slice(0, 5)) {
    v5.exec(migration);
  }

  v5.exec(`
    PRAGMA user_version = 5;
    INSERT INTO jobs (id, repoPath, branchName, worktreePath, state, provider, threadId, threadLink)
      VALUES ('auth', '/repo', 'openmill/auth', '/worktrees/auth', 'running', 'codex', 't-1', 'https://t3/t-1');
    INSERT INTO runs (jobKey, provider, threadId, t3RunId, startedAt)
      VALUES (1, 'codex', 't-1', 'r-1', 1000), (1, 'codex', 't-1', NULL, 2000);
  `);
  v5.close();

  db = openDb(path);

  expect(userVersion(db)).toBe(migrations.length);
  expect(getJob(db, 1)).toMatchObject({
    id: "auth",
    state: "running",
    runner: "t3",
    agent: "codex",
    threadId: "t-1",
    threadLink: "https://t3/t-1",
    agentSessionId: null,
  });
  expect(listRuns(db, 1)).toMatchObject([
    { runnerRunId: "r-1", startedAt: new Date(1000), statusAt: null, deliveredAt: null },
    { runnerRunId: null, startedAt: new Date(2000), statusAt: null, deliveredAt: null },
  ]);
});

test("migrates v6 Rex jobs without mistaking the agent conversation for the Rex session", () => {
  const path = join(dir, "openmill.db");
  const v6 = new DatabaseSync(path);

  for (const migration of migrations.slice(0, 6)) {
    v6.exec(migration);
  }

  v6.exec(`
    PRAGMA user_version = 6;
    INSERT INTO jobs (id, repoPath, branchName, worktreePath, runner, threadId, agentSessionId)
      VALUES ('auth', '/repo', 'openmill/auth', '/worktrees/auth', 'rex', 'block-1', 'agent-1');
  `);
  v6.close();

  db = openDb(path);

  expect(getJob(db, 1)).toMatchObject({
    threadId: "block-1",
    agentSessionId: "agent-1",
    rexSessionId: null,
  });

  updateJob(db, 1, { rexSessionId: "session-1" });
  db.close();
  db = openDb(path);

  expect(getJob(db, 1)).toMatchObject({ agentSessionId: "agent-1", rexSessionId: "session-1" });
});

test("migrates v7 jobs without a PR title, and saving one doesn't count as a job update", () => {
  const path = join(dir, "openmill.db");
  const v7 = new DatabaseSync(path);

  for (const migration of migrations.slice(0, 7)) {
    v7.exec(migration);
  }

  v7.exec(`
    PRAGMA user_version = 7;
    INSERT INTO jobs (id, repoPath, branchName, worktreePath, prUrl, updatedAt)
      VALUES ('auth', '/repo', 'openmill/auth', '/worktrees/auth', 'https://github.com/o/r/pull/7', 1000);
  `);
  v7.close();

  db = openDb(path);
  expect(getJob(db, 1)).toMatchObject({ prTitle: null, updatedAt: new Date(1000) });

  setPrTitle(db, 1, "Add auth");
  expect(getJob(db, 1)).toMatchObject({ prTitle: "Add auth", updatedAt: new Date(1000) });
});

test("migrates a v8 PR observation with no thread comments or requested changes", () => {
  const path = join(dir, "openmill.db");
  const v8 = new DatabaseSync(path);

  for (const migration of migrations.slice(0, 8)) {
    v8.exec(migration);
  }

  v8.exec(`
    PRAGMA user_version = 8;
    INSERT INTO jobs (id, repoPath, branchName, worktreePath)
      VALUES ('auth', '/repo', 'openmill/auth', '/worktrees/auth');
    INSERT INTO pr_observations (jobKey, prUrl, polledAt, state, headSha, checks, unresolvedThreads, latestReviewId)
      VALUES (1, 'https://example.com/pr/1', 0, 'OPEN', 'abc', '{"state":null,"checks":[]}', '["t1"]', 'r1');
  `);
  v8.close();

  db = openDb(path);

  expect(userVersion(db)).toBe(migrations.length);
  expect(getObservation(db, 1)).toMatchObject({
    headSha: "abc",
    unresolvedThreads: ["t1"],
    latestReviewId: "r1",
    threadComments: {},
    changesRequestedReviewId: null,
  });
});

test("migrates v9 jobs and runs from provider to agent without losing what a resume needs", () => {
  const path = join(dir, "openmill.db");
  const v9 = new DatabaseSync(path);

  for (const migration of migrations.slice(0, 9)) {
    v9.exec(migration);
  }

  v9.exec(`
    PRAGMA user_version = 9;
    INSERT INTO jobs (id, repoPath, branchName, worktreePath, state, runner, provider, model, effort, threadId, agentSessionId, rexSessionId, nextRun)
      VALUES
        ('t3-job', '/repo', 'openmill/t3-job', '/worktrees/t3-job', 'done', 't3', 'claudeAgent', 'anthropic/opus', 'high', 't-1', NULL, NULL, NULL),
        ('rex-job', '/repo', 'openmill/rex-job', '/worktrees/rex-job', 'queued', 'rex', 'agy', NULL, NULL, 'block-1', 'agent-1', 'session-1',
          '{"kind":"followup","trigger":null,"gate":null,"startSha":"abc","resume":true}'),
        ('default-job', '/repo', 'openmill/default-job', '/worktrees/default-job', 'queued', 't3', NULL, NULL, NULL, NULL, NULL, NULL, NULL);
    INSERT INTO job_dependencies (jobKey, dependsOnKey) VALUES (2, 1);
    INSERT INTO runs (jobKey, provider, model, effort, threadId, runnerRunId, startedAt, endedAt, result)
      VALUES
        (1, 'codex', 'gpt-5', 'low', 't-0', 'r-0', 1000, 2000, '{"status":"done"}'),
        (1, 'my-claude', 'anthropic/opus', 'high', 't-1', 'r-1', 3000, NULL, NULL);
  `);
  v9.close();

  db = openDb(path);

  expect(userVersion(db)).toBe(migrations.length);
  expect(getJob(db, 1)).toMatchObject({
    runner: "t3",
    agent: "claudeAgent",
    model: "anthropic/opus",
    effort: "high",
    threadId: "t-1",
  });
  expect(getJob(db, 2)).toMatchObject({
    runner: "rex",
    agent: "agy",
    threadId: "block-1",
    agentSessionId: "agent-1",
    rexSessionId: "session-1",
    nextRun: { kind: "followup", startSha: "abc", resume: true },
  });
  expect(getJob(db, 3)).toMatchObject({ agent: null, threadId: null });
  expect(listDependencies(db)).toEqual([[2, 1]]);
  expect(listRuns(db, 1)).toMatchObject([
    { agent: "codex", model: "gpt-5", runnerRunId: "r-0", result: { status: "done" } },
    { agent: "my-claude", model: "anthropic/opus", runnerRunId: "r-1", endedAt: null },
  ]);
});

test("migrates v10 jobs without a pending question, and keeps one across a restart", () => {
  const path = join(dir, "openmill.db");
  const v10 = new DatabaseSync(path);

  for (const migration of migrations.slice(0, 10)) {
    v10.exec(migration);
  }

  v10.exec(`
    PRAGMA user_version = 10;
    INSERT INTO jobs (id, repoPath, branchName, worktreePath, runner, state, blockedReason)
      VALUES ('auth', '/repo', 'openmill/auth', '/worktrees/auth', 'rex', 'needs_input', 'the PR conflicts with main');
  `);
  v10.close();

  db = openDb(path);
  expect(userVersion(db)).toBe(migrations.length);
  expect(getJob(db, 1)).toMatchObject({
    state: "needs_input",
    blockedReason: "the PR conflicts with main",
    pendingInputReason: null,
  });

  updateJob(db, 1, { pendingInputReason: "Which database?" });
  db.close();
  db = openDb(path);
  expect(getJob(db, 1)?.pendingInputReason).toBe("Which database?");

  updateJob(db, 1, { pendingInputReason: null });
  expect(getJob(db, 1)?.pendingInputReason).toBeNull();
});

test("migrates v12 jobs to add sessionLabel and round-trips it", () => {
  const path = join(dir, "openmill.db");
  const v12 = new DatabaseSync(path);

  for (const migration of migrations.slice(0, 12)) {
    v12.exec(migration);
  }

  v12.exec(`
    PRAGMA user_version = 12;
    INSERT INTO jobs (id, repoPath, branchName, worktreePath, runner, state, threadId, updatedAt)
      VALUES ('auth', '/repo', 'openmill/auth', '/worktrees/auth', 'rex', 'running', 'block-1', 1000);
  `);
  v12.close();

  db = openDb(path);
  expect(userVersion(db)).toBe(migrations.length);
  expect(getJob(db, 1)).toMatchObject({
    id: "auth",
    threadId: "block-1",
    sessionLabel: null,
    updatedAt: new Date(1000),
  });

  setSessionLabel(db, 1, "openmill / #42 Add auth");
  expect(getJob(db, 1)).toMatchObject({
    sessionLabel: "openmill / #42 Add auth",
    updatedAt: new Date(1000),
  });

  updateJob(db, 1, { sessionLabel: "openmill / repo/auth" });
  db.close();
  db = openDb(path);
  expect(getJob(db, 1)?.sessionLabel).toBe("openmill / repo/auth");

  updateJob(db, 1, { sessionLabel: null });
  expect(getJob(db, 1)?.sessionLabel).toBeNull();
});

test("migrates v14 jobs without a takeover, and keeps one across a restart", () => {
  const path = join(dir, "openmill.db");
  const v14 = new DatabaseSync(path);

  for (const migration of migrations.slice(0, 14)) {
    v14.exec(migration);
  }

  v14.exec(`
    PRAGMA user_version = 14;
    INSERT INTO jobs (id, repoPath, branchName, worktreePath, runner, state)
      VALUES ('auth', '/repo', 'openmill/auth', '/worktrees/auth', 'rex', 'failed');
  `);
  v14.close();

  db = openDb(path);
  expect(userVersion(db)).toBe(migrations.length);
  expect(getJob(db, 1)?.takeover).toBeNull();

  updateJob(db, 1, { takeover: { transcript: "/t.jsonl", reason: null } });
  db.close();
  db = openDb(path);
  expect(getJob(db, 1)?.takeover).toEqual({ transcript: "/t.jsonl", reason: null });
});

test("migrates v13 jobs to canonical repoId, worker identity, and pendingAction", () => {
  const path = join(dir, "openmill.db");
  const v13 = new DatabaseSync(path);

  for (const migration of migrations.slice(0, 13)) {
    v13.exec(migration);
  }

  v13.exec(`
    PRAGMA user_version = 13;
    INSERT INTO jobs (id, repoPath, branchName, worktreePath, runner, state, sessionLabel, updatedAt)
      VALUES
        ('auth', '/work/app', 'openmill/auth', '/worktrees/auth', 'rex', 'running', 'openmill / app/auth', 1000),
        ('auth', '/work/other', 'openmill/auth', '/worktrees/other-auth', 'rex', 'done', NULL, 2000);
  `);
  v13.close();

  db = openDb(path);
  expect(userVersion(db)).toBe(migrations.length);
  expect(getJob(db, 1)).toMatchObject({
    id: "auth",
    repoId: "/work/app",
    repoPath: "/work/app",
    sessionLabel: "openmill / app/auth",
    workerId: null,
    workerName: null,
    pendingAction: null,
    updatedAt: new Date(1000),
  });
  expect(getJob(db, 2)).toMatchObject({
    id: "auth",
    repoId: "/work/other",
    repoPath: "/work/other",
    workerId: null,
    workerName: null,
    pendingAction: null,
    updatedAt: new Date(2000),
  });

  backfillJobMetadata(db, 1, {
    repoId: "github.com/org/app",
    workerId: "w-1",
    workerName: "mac-studio",
  });
  expect(getJob(db, 1)).toMatchObject({
    repoId: "github.com/org/app",
    repoPath: "/work/app",
    workerId: "w-1",
    workerName: "mac-studio",
    updatedAt: new Date(1000),
  });
  expect(findJob(db, "github.com/org/app", "auth")?.key).toBe(1);
  expect(findJob(db, "/work/app", "auth")).toBeUndefined();

  // Enforces UNIQUE(repoId, id) even when repoPath differs.
  const open = db;

  expect(() =>
    insertJob(open, {
      ...job,
      id: "auth",
      repoId: "github.com/org/app",
      repoPath: "/Users/other/app",
    }),
  ).toThrow(/UNIQUE/);

  // Allows the same id under a different repoId, and round-trips pendingAction.
  const second = insertJob(db, {
    ...job,
    id: "auth",
    repoId: "github.com/org/another",
    repoPath: "/Users/other/another",
    workerId: "w-2",
    workerName: "linux-box",
    pendingAction: "cancel",
  });

  db.close();
  db = openDb(path);
  expect(getJob(db, second.key)).toMatchObject({
    repoId: "github.com/org/another",
    repoPath: "/Users/other/another",
    workerId: "w-2",
    workerName: "linux-box",
    pendingAction: "cancel",
  });
});

test("rejects a database created by a newer schema version", () => {
  const path = join(dir, "future.db");
  const future = new DatabaseSync(path);

  future.exec(`PRAGMA user_version = ${migrations.length + 1};`);
  future.close();

  expect(() => openDb(path)).toThrow(/newer than this version of openmill supports/);
});
