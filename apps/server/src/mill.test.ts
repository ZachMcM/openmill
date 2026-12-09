import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_CONFIG } from "@openmill/core";
import {
  getJob,
  insertJob,
  insertRun,
  latestRun,
  openDb,
  type Db,
  type Job,
  type NewJob,
} from "@openmill/db";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GitHub } from "./github.ts";
import { Mill } from "./mill.ts";
import { APPROVED_MESSAGE, RESUMED_MESSAGE } from "./mill/session.ts";
import { resolvePaths, type Paths } from "./paths.ts";
import type { Runner, ThreadState } from "./runner/types.ts";

vi.mock("./notifier/index.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./notifier/index.ts")>()),
  createNotify: () => () => {},
}));

let home: string;
let db: Db;
let paths: Paths;
let instance: Mill | undefined;

const repo = "/src/app";

function thread(overrides: Partial<ThreadState> = {}): ThreadState {
  return {
    threadId: "t-1",
    title: "login",
    link: "https://t3/t-1",
    status: "running",
    activeRunId: "run-1",
    latestRunId: "run-1",
    pendingRequestCount: 0,
    pendingBackgroundTasks: 0,
    branch: "openmill/login",
    worktreePath: "/wt/t3/login",
    linkedPullRequestUrl: null,
    error: null,
    ...overrides,
  };
}

function fakeRunner(threads: ThreadState[] = []) {
  return {
    ready: vi.fn<Runner["ready"]>(async () => ({ ok: true })),
    start: vi.fn<Runner["start"]>(async () => ({
      threadId: "t-1",
      link: "https://t3/t-1",
      runId: "run-1",
      worktreePath: "/wt/t3/login",
    })),
    send: vi.fn<Runner["send"]>(async () => ({ runId: "run-2" })),
    list: vi.fn<Runner["list"]>(async () => threads),
    show: vi.fn<Runner["show"]>(async (id) => threads.find((other) => other.threadId === id)),
    open: vi.fn<Runner["open"]>(async () => {}),
  };
}

function github(): GitHub {
  return {
    findOpenDraft: async () => undefined,
    graphql: vi.fn<GitHub["graphql"]>(),
    graphqlResetAt: vi.fn<GitHub["graphqlResetAt"]>(),
    editPrBase: vi.fn<GitHub["editPrBase"]>(),
    token: vi.fn<GitHub["token"]>().mockRejectedValue(new Error("no token in tests")),
  };
}

function job(id: string, fields: Partial<NewJob> = {}): number {
  return insertJob(db, {
    id,
    repoPath: repo,
    docPath: `/docs/${id}.md`,
    docSnapshot: "",
    branchName: `openmill/${id}`,
    worktreePath: `/wt/${id}`,
    baseBranch: "origin/main",
    prBaseBranch: "main",
    ...fields,
  }).key;
}

function stored(key: number): Job {
  const row = getJob(db, key);

  if (!row) {
    throw new Error(`no job ${key}`);
  }

  return row;
}

function mill(runner: Runner): Mill {
  instance = new Mill({
    db,
    paths,
    config: { ...DEFAULT_CONFIG, provider: "codex", model: "gpt-6", effort: "high" },
    runner,
    github: github(),
  });

  return instance;
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "openmill-mill-"));
  db = openDb(":memory:");
  vi.stubEnv("OPENMILL_HOME", home);
  paths = resolvePaths();
});

afterEach(async () => {
  await instance?.close();
  instance = undefined;
  vi.unstubAllEnvs();
  db.$client.close();
  rmSync(home, { recursive: true, force: true });
});

describe("launching jobs", () => {
  it("starts a T3 Code thread in a new worktree and records it", async () => {
    const runner = fakeRunner();
    const key = job("login");

    mill(runner).reconcile();

    await vi.waitFor(() => expect(getJob(db, key)?.threadId).toBe("t-1"));
    expect(runner.start).toHaveBeenCalledWith(
      expect.objectContaining({
        repoPath: repo,
        title: "login",
        baseBranch: "origin/main",
        branchName: "openmill/login",
        provider: "codex",
        model: "gpt-6",
        effort: "high",
        message: expect.stringContaining("Spec: the file at /docs/login.md"),
      }),
    );
    expect(getJob(db, key)).toMatchObject({
      state: "running",
      threadLink: "https://t3/t-1",
      worktreePath: "/wt/t3/login",
    });
    expect(latestRun(db, key)).toMatchObject({
      threadId: "t-1",
      t3RunId: "run-1",
      kind: "feature",
    });
  });

  it("sends a resumed run to the job's existing thread", async () => {
    const runner = fakeRunner();
    const key = job("login", { threadId: "t-1" });

    mill(runner).reconcile();

    await vi.waitFor(() => expect(latestRun(db, key)?.t3RunId).toBe("run-2"));
    expect(runner.start).not.toHaveBeenCalled();
    expect(runner.send).toHaveBeenCalledWith("t-1", RESUMED_MESSAGE);
  });

  it("fails the job when t3 isn't ready", async () => {
    const runner = fakeRunner();
    const key = job("login");

    runner.ready.mockResolvedValue({ ok: false, reason: "t3 isn't installed" });
    mill(runner).reconcile();

    await vi.waitFor(() => expect(getJob(db, key)?.state).toBe("failed"));
    expect(latestRun(db, key)?.result).toEqual({ status: "failed", reason: "t3 isn't installed" });
  });

  it("fails a running job whose thread never started", () => {
    const key = job("login", { state: "running" });

    insertRun(db, { jobKey: key, effort: "medium" });
    mill(fakeRunner()).reconcile();

    expect(getJob(db, key)?.state).toBe("failed");
  });
});

describe("cancel", () => {
  it("cancels the job and reports a thread that is still working", async () => {
    const runner = fakeRunner([thread()]);
    const key = job("login", { state: "running", threadId: "t-1", threadLink: "https://t3/t-1" });

    insertRun(db, { jobKey: key, effort: "medium", threadId: "t-1" });

    const result = await mill(runner).cancel(stored(key));

    expect(result).toEqual({
      state: "cancelled",
      threadId: "t-1",
      threadLink: "https://t3/t-1",
      stillRunning: true,
    });
    expect(getJob(db, key)?.state).toBe("cancelled");
    expect(latestRun(db, key)?.result).toEqual({ status: "cancelled" });
  });

  it("still cancels when t3 can't be reached", async () => {
    const runner = fakeRunner();
    const key = job("login", { state: "needs_input", threadId: "t-1" });

    runner.show.mockRejectedValue(new Error("t3 down"));

    await expect(mill(runner).cancel(stored(key))).resolves.toMatchObject({
      state: "cancelled",
      stillRunning: false,
    });
  });
});

describe("open", () => {
  it("opens the thread link, looking it up when it wasn't stored", async () => {
    const runner = fakeRunner([thread({ link: "https://t3/shown" })]);
    const linked = job("login", { threadId: "t-1", threadLink: "https://t3/t-1" });
    const unlinked = job("signup", { threadId: "t-1" });
    const subject = mill(runner);

    await subject.open(stored(linked));
    await subject.open(stored(unlinked));

    expect(runner.open.mock.calls).toEqual([["https://t3/t-1"], ["https://t3/shown"]]);
  });

  it("refuses a job with no thread", async () => {
    const key = job("login");

    await expect(mill(fakeRunner()).open(stored(key))).rejects.toThrow(
      "login has no T3 Code thread yet",
    );
  });
});

describe("requeue", () => {
  it("approves an awaiting_push follow-up by queuing the approval message", async () => {
    const key = job("login", {
      state: "awaiting_push",
      threadId: "t-1",
      prUrl: "https://github.com/o/r/pull/1",
    });

    insertRun(db, {
      jobKey: key,
      effort: "medium",
      kind: "followup",
      gate: "closed",
      trigger: { reviewId: "r1", threads: ["t"], checks: [], headSha: "h1" },
    });

    const subject = mill(fakeRunner());

    await subject.close();
    expect(await subject.requeue(stored(key))).toBe("queued");
    expect(getJob(db, key)?.nextRun).toMatchObject({
      kind: "followup",
      gate: "open",
      resume: true,
      message: APPROVED_MESSAGE,
    });
  });

  it("points a needs_input job without a PR at its thread", async () => {
    const key = job("login", { state: "needs_input", threadId: "t-1" });

    await expect(mill(fakeRunner()).requeue(stored(key))).rejects.toThrow(
      "reply in its T3 Code thread",
    );
  });
});
