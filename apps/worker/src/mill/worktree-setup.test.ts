import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { DEFAULT_CONFIG, type Config } from "@openmill/core";
import {
  getJob,
  insertJob,
  latestRun,
  openDb,
  updateJob,
  type Db,
  type Job,
} from "@openmill/server/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRexRunner } from "../runner/rex/index.ts";
import { setUpWorktree } from "../runner/rex/worktree.ts";
import { gitDirs, openNewBranch } from "../sys/git.ts";
import type { MillDeps } from "./context.ts";
import { removeWorktreeIfSafe } from "./lifecycle.ts";
import { launch } from "./session.ts";
import { TEST_WORKER_ID, makeMillDeps } from "./test-helpers.ts";

const BRANCH = "openmill/job-1";

// Stands in for the rex CLI. It records whether setup had finished when a tab opened, and reports
// every block as closed so that a second launch reopens the job's tab, unless TEST_LIVE is set.
const FAKE_REX = `#!/bin/sh
case "$*" in
  version) echo "rex 1.0.0" ;;
  *" ls --json") echo '{"sessions":[]}' ;;
  *" new openmill "*)
    if [ -f "$TEST_WORKTREE/setup" ]; then echo ready; else echo bare; fi >> "$TEST_TABS"
    echo '{"session_id":"session-1","initial_windows":[{"block_ids":["block-1"]}]}' ;;
  *" process")
    [ -n "$TEST_LIVE" ] || { echo "not found" >&2; exit 3; }
    echo '{"foreground":{"pid":1,"name":"claude"}}' ;;
  *" program_status")
    echo '{"records":[{"state":"idle","updated_at":"2026-01-01T00:00:00Z","owner":{"pid":1,"name":"claude"}}]}' ;;
  *"send -b "*) cat >> "$TEST_SENT" ;;
  *"send-key "*) ;;
  *) echo "not found" >&2; exit 3 ;;
esac
`;

let db: Db;
let dir: string;
let repo: string;
let worktree: string;
let ctx: MillDeps;
let job: Job;
let logged: string[];

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
}

beforeEach(() => {
  db = openDb(":memory:");
  dir = realpathSync(mkdtempSync(join(tmpdir(), "openmill-setup-")));
  repo = join(dir, "repo");
  worktree = join(dir, "worktree");
  logged = [];

  git(dir, "init", "-q", "--bare", "origin.git");
  git(dir, "init", "-q", "-b", "main", repo);
  git(repo, "config", "user.email", "test@example.com");
  git(repo, "config", "user.name", "Test");
  git(repo, "remote", "add", "origin", join(dir, "origin.git"));
  git(repo, "commit", "-q", "--allow-empty", "-m", "base");
  git(repo, "push", "-q", "origin", "main");

  const bin = join(dir, "bin");

  mkdirSync(bin);
  writeFileSync(join(bin, "rex"), FAKE_REX, { mode: 0o755 });
  vi.stubEnv("PATH", `${bin}${delimiter}${process.env.PATH}`);
  vi.stubEnv("TEST_WORKTREE", worktree);
  vi.stubEnv("TEST_TABS", join(dir, "tabs"));
  vi.stubEnv("TEST_SENT", join(dir, "sent"));

  const log = (message: string) => void logged.push(message);
  const rex = createRexRunner(join(dir, "rex-session"), log);

  ctx = makeMillDeps({ db, log, runners: { rex: { ...rex, ready: async () => ({ ok: true }) } } });
  job = insertJob(db, {
    id: "job-1",
    repoId: repo,
    repoPath: repo,
    targetKind: "prompt",
    targetRef: "fix the bug",
    branchName: BRANCH,
    worktreePath: worktree,
    runner: "rex",
    workerId: TEST_WORKER_ID,
    agent: "claude",
    state: "queued",
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

async function run(command: string): Promise<Job | undefined> {
  const config: Config = {
    ...DEFAULT_CONFIG,
    runner: "rex",
    repos: { [repo]: { base: "origin/main", rex_worktree_setup: command } },
  };

  updateJob(db, job.key, { state: "queued" });
  await ctx.state.refresh();
  launch(ctx, job.key, config);
  await ctx.launches.drain();

  return getJob(db, job.key);
}

function tabs(): string[] {
  const file = join(dir, "tabs");

  return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n") : [];
}

describe("rex_worktree_setup", () => {
  it("runs in the new worktree before the agent tab opens", async () => {
    const started = await run(
      'printf "%s\\n" "$PWD" "$OPENMILL_REPO_PATH" "$OPENMILL_WORKTREE_PATH" "$OPENMILL_BRANCH" "$OPENMILL_JOB_ID" > setup',
    );

    expect(started).toMatchObject({
      state: "running",
      threadId: "block-1",
      sessionLabel: "openmill / repo/job-1",
    });
    expect(tabs()).toEqual(["ready"]);
    expect(readFileSync(join(worktree, "setup"), "utf8").trim().split("\n")).toEqual([
      worktree,
      repo,
      worktree,
      BRANCH,
      "job-1",
    ]);
  });

  it("fails the job without opening a tab, then runs again on requeue", async () => {
    const failed = await run("echo no lockfile >&2; exit 7");

    expect(failed).toMatchObject({ state: "failed", threadId: null });
    expect(latestRun(db, job.key)?.result?.reason).toMatch(/exited with 7: no lockfile/);
    expect(logged.join("\n")).toContain("no lockfile");
    expect(tabs()).toEqual([]);

    expect(await run("touch setup")).toMatchObject({ state: "running" });
    expect(tabs()).toEqual(["ready"]);
  });

  it("runs again on reopen only when the worktree had to be recreated", async () => {
    const command = "echo ran >> setup";
    const runs = () => readFileSync(join(worktree, "setup"), "utf8").trim().split("\n");

    await run(command);
    expect(await run(command)).toMatchObject({ state: "running" });
    expect(runs()).toEqual(["ran"]);

    rmSync(worktree, { recursive: true });
    expect(await run(command)).toMatchObject({ state: "running" });
    expect(runs()).toEqual(["ran"]);
  });

  it("leaves a worktree alone that a job on another server created", async () => {
    await openNewBranch(repo, worktree, BRANCH, "main", { key: job.key, createdAt: 0 });

    expect(await run("touch setup")).toMatchObject({ state: "failed", threadId: null });
    expect(latestRun(db, job.key)?.result?.reason).toMatch(/belongs to another job/);
    expect(tabs()).toEqual([]);

    const refused = ctx.state.getJob(job.key);

    expect(refused && (await removeWorktreeIfSafe(ctx, refused))).toBeUndefined();
    expect(existsSync(worktree)).toBe(true);
    expect(git(repo, "branch", "--list", BRANCH)).toContain(BRANCH);
  });

  it("doesn't resume a live session once another job has the worktree", async () => {
    await run("touch setup");
    vi.stubEnv("TEST_LIVE", "1");

    expect(await run("touch setup")).toMatchObject({ state: "running" });

    const sent = readFileSync(join(dir, "sent"), "utf8");

    git(repo, "worktree", "remove", "--force", worktree);
    await openNewBranch(repo, worktree, BRANCH, "main", { key: job.key, createdAt: 0 });

    expect(await run("touch setup")).toMatchObject({ state: "failed" });
    expect(latestRun(db, job.key)?.result?.reason).toMatch(/belongs to another job/);
    expect(readFileSync(join(dir, "sent"), "utf8")).toBe(sent);
  });

  it("stops everything the command started when it times out", async () => {
    await openNewBranch(repo, worktree, BRANCH, "main", { key: 1, createdAt: 0 });

    const { gitDir } = await gitDirs(worktree);
    const input = {
      repoPath: repo,
      worktreePath: worktree,
      branchName: BRANCH,
      jobId: job.id,
      isCurrent: () => true,
      worktreeSetup: "sleep 60 & echo $! > pid; wait",
    };

    await expect(setUpWorktree(input, gitDir, { log: () => {}, timeoutMs: 500 })).rejects.toThrow(
      /timed out after 0.5 seconds/,
    );

    const pid = Number(readFileSync(join(worktree, "pid"), "utf8"));

    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(/ESRCH/));
  });
});
