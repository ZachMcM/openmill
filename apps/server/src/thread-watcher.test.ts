import { DEFAULT_CONFIG, type NotificationEvent } from "@openmill/core";
import {
  getJob,
  insertJob,
  insertRun,
  latestRun,
  listJobs,
  openDb,
  type Db,
  type NewJob,
  type NewRun,
} from "@openmill/db";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { branchState } from "./git.ts";
import type { GitHub } from "./github.ts";
import type { MillContext } from "./mill/context.ts";
import { NO_DRAFT_REASON, WAITING_REASON, applyThread } from "./mill/threads.ts";
import type { NotificationPayload } from "./notifier/types.ts";
import { resolvePaths } from "./paths.ts";
import type { Runner, ThreadState } from "./runner/types.ts";
import { ThreadWatcher, isTracked, type TrackedJob } from "./thread-watcher.ts";

vi.mock("./git.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./git.ts")>()),
  git: vi.fn<(typeof import("./git.ts"))["git"]>(async () => ""),
  branchState: vi.fn<(typeof import("./git.ts"))["branchState"]>(),
}));

const repo = "/src/app";
const prUrl = "https://github.com/o/r/pull/1";
const earlier = () => new Date(Date.now() - 60_000);

let db: Db;
let sent: NotificationEvent[];
let drafts: Record<string, string>;

function thread(overrides: Partial<ThreadState> = {}): ThreadState {
  return {
    threadId: "t-1",
    title: "login",
    link: "https://t3/t-1",
    status: "completed",
    activeRunId: null,
    latestRunId: "run-1",
    pendingRequestCount: 0,
    pendingBackgroundTasks: 0,
    branch: "openmill/login",
    worktreePath: null,
    linkedPullRequestUrl: null,
    error: null,
    ...overrides,
  };
}

function fakeRunner(threads: ThreadState[] = []) {
  return {
    ready: vi.fn<Runner["ready"]>(async () => ({ ok: true })),
    start: vi.fn<Runner["start"]>(),
    send: vi.fn<Runner["send"]>(),
    list: vi.fn<Runner["list"]>(async () => threads),
    show: vi.fn<Runner["show"]>(async (id) => threads.find((other) => other.threadId === id)),
    open: vi.fn<Runner["open"]>(),
  };
}

function context(): MillContext {
  return {
    db,
    paths: resolvePaths(),
    runner: fakeRunner(),
    github: {
      findOpenDraft: async (_repo, branch) => drafts[branch],
    } as GitHub,
    log: () => {},
    debug: () => {},
    notifier: (payload: NotificationPayload) => sent.push(payload.event),
    config: DEFAULT_CONFIG,
    preparing: new Set(),
    staleHeads: new Map(),
    schedule: () => {},
    emitChange: () => {},
    refresh: async () => undefined,
    wakeThreads: () => {},
  };
}

function job(state: string, fields: Partial<NewJob> = {}, run: Partial<NewRun> = {}): number {
  const { key } = insertJob(db, {
    id: "login",
    repoPath: repo,
    docPath: "/docs/login.md",
    docSnapshot: "",
    branchName: "openmill/login",
    worktreePath: "/wt/login",
    state,
    threadId: "t-1",
    ...fields,
  });

  insertRun(db, { jobKey: key, effort: "medium", t3RunId: "run-1", startedAt: earlier(), ...run });

  return key;
}

function tracked(): TrackedJob[] {
  return listJobs(db).filter(isTracked);
}

beforeEach(() => {
  db = openDb(":memory:");
  sent = [];
  drafts = {};
});

afterEach(() => {
  db.$client.close();
  vi.useRealTimers();
});

describe("applyThread while running", () => {
  it("finishes a feature run when the settled thread links a draft PR", async () => {
    const key = job("running");

    await applyThread(context(), key, thread({ linkedPullRequestUrl: prUrl }));

    expect(getJob(db, key)).toMatchObject({ state: "done", prUrl, threadLink: "https://t3/t-1" });
    expect(latestRun(db, key)?.result).toEqual({ status: "done" });
    expect(sent).toEqual(["pr_opened"]);
  });

  it("falls back to gh for the draft PR", async () => {
    const key = job("running");

    drafts["openmill/login"] = prUrl;
    await applyThread(context(), key, thread());

    expect(getJob(db, key)).toMatchObject({ state: "done", prUrl });
  });

  it("asks for input when the agent stops without a draft PR", async () => {
    const key = job("running");

    await applyThread(context(), key, thread());

    expect(getJob(db, key)?.state).toBe("needs_input");
    expect(latestRun(db, key)).toMatchObject({
      endedAt: null,
      result: { status: "needs_input", reason: NO_DRAFT_REASON },
    });
    expect(sent).toEqual(["needs_input"]);
  });

  it("waits out the moment before T3 registers a new run", async () => {
    const key = job("running", {}, { t3RunId: "run-2", startedAt: new Date() });

    await applyThread(context(), key, thread());

    expect(getJob(db, key)?.state).toBe("running");
  });

  it("keeps running while the thread or its background tasks are busy", async () => {
    const key = job("running");

    await applyThread(context(), key, thread({ status: "running", activeRunId: "run-1" }));
    await applyThread(context(), key, thread({ pendingBackgroundTasks: 1 }));

    expect(getJob(db, key)?.state).toBe("running");
  });

  it("moves to needs_input when the thread waits on a request", async () => {
    const key = job("running");

    await applyThread(context(), key, thread({ status: "running", pendingRequestCount: 1 }));

    expect(getJob(db, key)?.state).toBe("needs_input");
    expect(latestRun(db, key)?.result).toEqual({ status: "needs_input", reason: WAITING_REASON });
  });

  it("fails the job when the thread errors", async () => {
    const key = job("running");

    await applyThread(context(), key, thread({ status: "error", error: "provider crashed" }));

    expect(getJob(db, key)?.state).toBe("failed");
    expect(latestRun(db, key)?.result).toEqual({ status: "failed", reason: "provider crashed" });
    expect(sent).toEqual(["failed"]);
  });

  it("finishes a follow-up whose fixes are pushed", async () => {
    const key = job("running", { prUrl }, { kind: "followup", startSha: "h0" });

    vi.mocked(branchState).mockResolvedValue({ progressed: true, unpushed: false, dirty: false });
    await applyThread(context(), key, thread());

    expect(getJob(db, key)?.state).toBe("done");
    expect(latestRun(db, key)?.result).toEqual({ status: "done" });
  });

  it("holds a gated follow-up's unpushed commits for approval", async () => {
    const key = job("running", { prUrl }, { kind: "followup", gate: "closed", startSha: "h0" });

    vi.mocked(branchState).mockResolvedValue({ progressed: true, unpushed: true, dirty: false });
    await applyThread(context(), key, thread());

    expect(getJob(db, key)?.state).toBe("awaiting_push");
    expect(sent).toEqual(["followup_ready"]);
  });
});

describe("applyThread after a run", () => {
  it("resumes a needs_input job when someone answers in T3 Code", async () => {
    const key = job("needs_input", {}, { result: { status: "needs_input", reason: "?" } });

    await applyThread(context(), key, thread({ status: "running", activeRunId: "run-2" }));

    expect(getJob(db, key)?.state).toBe("running");
    expect(latestRun(db, key)?.result).toBeNull();
  });

  it("finishes a needs_input job once a draft PR appears", async () => {
    const key = job("needs_input");

    await applyThread(context(), key, thread({ linkedPullRequestUrl: prUrl }));

    expect(getJob(db, key)).toMatchObject({ state: "done", prUrl });
  });

  it("tracks a manual turn on a done job as an edit turn", async () => {
    const key = job("done", { prUrl }, { endedAt: earlier(), result: { status: "done" } });

    await applyThread(context(), key, thread({ status: "running", activeRunId: "run-2" }));
    expect(getJob(db, key)?.state).toBe("running");

    vi.mocked(branchState).mockResolvedValue({ progressed: true, unpushed: true, dirty: false });
    await applyThread(context(), key, thread({ latestRunId: "run-2" }));
    expect(getJob(db, key)?.state).toBe("needs_input");

    vi.mocked(branchState).mockResolvedValue({ progressed: true, unpushed: false, dirty: false });
    await applyThread(context(), key, thread({ status: "running", activeRunId: "run-3" }));
    await applyThread(context(), key, thread({ latestRunId: "run-3" }));
    expect(getJob(db, key)?.state).toBe("done");
  });

  it("opens the push gate when the human approves in T3 Code", async () => {
    const key = job("awaiting_push", { prUrl }, { kind: "followup", gate: "closed" });

    await applyThread(context(), key, thread({ status: "running", activeRunId: "run-2" }));

    expect(getJob(db, key)?.state).toBe("running");
    expect(latestRun(db, key)?.gate).toBe("open");
  });

  it("ignores a thread that isn't the job's", async () => {
    const key = job("running");

    await applyThread(context(), key, thread({ threadId: "t-other", linkedPullRequestUrl: prUrl }));

    expect(getJob(db, key)?.state).toBe("running");
  });
});

describe("ThreadWatcher", () => {
  it("lists each repo once and reads running and missing threads in full", async () => {
    job("running", { id: "a", threadId: "t-a" });
    job("done", { id: "b", threadId: "t-b" });
    job("done", { id: "c", threadId: "t-c" });
    job("queued", { id: "d", threadId: "t-d" });

    const runner = fakeRunner([thread({ threadId: "t-a" }), thread({ threadId: "t-b" })]);
    const onThread = vi.fn<(job: TrackedJob, thread: ThreadState) => Promise<void>>(async () => {});
    const watcher = new ThreadWatcher({ runner, jobs: tracked, onThread, log: () => {} });

    await watcher.poll();
    await watcher.close();

    expect(runner.list).toHaveBeenCalledOnce();
    expect(runner.list).toHaveBeenCalledWith(repo);
    expect(runner.show.mock.calls).toEqual([["t-a"], ["t-c"]]);
    expect(onThread.mock.calls.map(([trackedJob]) => trackedJob.id)).toEqual(["a", "b"]);
  });

  it("only re-reports an idle job's thread when it changes", async () => {
    job("done", { threadId: "t-1" });

    const threads = [thread()];
    const runner = fakeRunner(threads);
    const onThread = vi.fn<(job: TrackedJob, thread: ThreadState) => Promise<void>>(async () => {});
    const watcher = new ThreadWatcher({ runner, jobs: tracked, onThread, log: () => {} });

    await watcher.poll();
    await watcher.poll();
    threads[0] = thread({ status: "running" });
    await watcher.poll();
    await watcher.close();

    expect(onThread).toHaveBeenCalledTimes(2);
  });

  it("keeps polling while jobs are tracked and stops when none are", async () => {
    vi.useFakeTimers();

    const key = job("running");
    const runner = fakeRunner([thread()]);
    const watcher = new ThreadWatcher({
      runner,
      jobs: tracked,
      onThread: async () => {},
      log: () => {},
      intervalMs: 1_000,
    });

    watcher.wake();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(runner.list).toHaveBeenCalledTimes(2);

    db.$client.prepare(`UPDATE jobs SET state = 'cancelled' WHERE "key" = ?`).run(key);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(runner.list).toHaveBeenCalledTimes(2);

    await watcher.close();
  });

  it("survives a failing t3 list", async () => {
    job("done", { threadId: "t-1" });

    const runner = fakeRunner();
    const log = vi.fn<(message: string) => void>();

    runner.list.mockRejectedValue(new Error("t3 down"));
    runner.show.mockResolvedValue(thread());

    const watcher = new ThreadWatcher({ runner, jobs: tracked, onThread: async () => {}, log });

    await watcher.poll();
    await watcher.close();

    expect(log).toHaveBeenCalledWith(expect.stringContaining("t3 down"));
    expect(runner.show).toHaveBeenCalledWith("t-1");
  });
});
