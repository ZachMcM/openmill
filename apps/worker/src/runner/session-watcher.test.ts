import type { StateJob } from "@openmill/core";
import { expect, it, vi } from "vitest";
import { makeRunner } from "../mill/test-helpers.ts";
import { SessionWatcher } from "./session-watcher.ts";
import type { Runner, SessionLookup, SessionState, WatchListener } from "./types.ts";

function makeJob(overrides: Partial<StateJob> = {}): StateJob {
  return {
    key: 1,
    id: "job-1",
    repoId: "/repo",
    repoPath: "/repo",
    targetKind: "prompt",
    targetRef: "fix the bug",
    interactive: false,
    baseBranch: null,
    prBaseBranch: null,
    requestedBase: null,
    branchName: "openmill/job-1",
    worktreePath: "/worktree",
    runner: "rex",
    agent: null,
    model: null,
    effort: null,
    state: "running",
    blockedReason: null,
    pendingInputReason: null,
    waitReason: null,
    prUrl: null,
    prTitle: null,
    threadId: "block-1",
    sessionLabel: null,
    threadLink: null,
    agentSessionId: null,
    rexSessionId: null,
    nextRun: null,
    takeover: null,
    restack: null,
    workerId: "test-worker",
    workerName: "test-host",
    pendingAction: null,
    createdAt: 0,
    updatedAt: 0,
    ...overrides,
  };
}

it("checks once more after wakes that arrive during a check", async () => {
  const jobs = [makeJob()];
  const firstCheck = Promise.withResolvers<SessionLookup>();
  const show = vi
    .fn<Runner["show"]>()
    .mockReturnValueOnce(firstCheck.promise)
    .mockResolvedValue("gone");
  const watcher = new SessionWatcher({
    jobs: () => jobs,
    runners: { rex: { show } as unknown as Runner },
    onSession: async () => {},
    recheckAt: () => undefined,
    log: () => {},
  });

  vi.useFakeTimers();

  try {
    const polling = watcher.poll();

    await vi.waitFor(() => expect(show).toHaveBeenCalledTimes(1));
    watcher.wake("rex");
    watcher.wake("rex");
    watcher.wake();
    await vi.advanceTimersByTimeAsync(0);
    expect(show).toHaveBeenCalledTimes(1);

    firstCheck.resolve("gone");
    await polling;
    await vi.advanceTimersByTimeAsync(100);
    expect(show).toHaveBeenCalledTimes(2);
  } finally {
    await watcher.close();
    vi.useRealTimers();
  }
});

it("polls often until events connect, and again when they stop or a read fails", async () => {
  const jobs = [makeJob()];
  const show = vi.fn<Runner["show"]>().mockResolvedValue("gone");
  let listener!: WatchListener;
  const watcher = new SessionWatcher({
    jobs: () => jobs,
    runners: {
      rex: {
        show,
        watch: (given: WatchListener) => {
          listener = given;

          return () => {};
        },
      } as unknown as Runner,
    },
    onSession: async () => {},
    recheckAt: () => undefined,
    log: () => {},
  });
  const readsWithin = async (ms: number) => {
    show.mockClear();
    await vi.advanceTimersByTimeAsync(ms);

    return show.mock.calls.length;
  };

  vi.useFakeTimers();

  try {
    await watcher.poll();
    expect(await readsWithin(5_000)).toBe(2);

    listener.onConnection(true);
    expect(await readsWithin(0)).toBe(1);
    expect(await readsWithin(29_000)).toBe(0);
    show.mockRejectedValueOnce(new Error("no server"));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await readsWithin(2_500)).toBe(1);
    expect(await readsWithin(29_000)).toBe(0);

    listener.onConnection(false);
    expect(await readsWithin(5_000)).toBe(3);
  } finally {
    await watcher.close();
    vi.useRealTimers();
  }
});

it("sees a short turn on a done job while another job in its repo is active", async () => {
  const jobs = [makeJob(), makeJob({ key: 2, id: "job-2", state: "done", threadId: "block-2" })];
  let status: SessionState["status"] = "done";
  const seen: string[] = [];
  const watcher = new SessionWatcher({
    jobs: () => jobs,
    runners: {
      rex: makeRunner({
        show: async (threadId) => ({
          threadId,
          status,
          statusUpdatedAt: new Date(0),
          pendingRequestCount: 0,
          pendingBackgroundTasks: 0,
          error: null,
        }),
      }),
    },
    onSession: async (job, session) => {
      if (job.id === "job-2" && session !== "gone") {
        seen.push(session.status);
      }
    },
    recheckAt: () => undefined,
    log: () => {},
  });

  vi.useFakeTimers();

  try {
    await watcher.poll();
    status = "running";
    await vi.advanceTimersByTimeAsync(9_000);
    status = "done";
    await vi.advanceTimersByTimeAsync(9_000);
    expect(seen).toEqual(["done", "running", "done"]);
  } finally {
    await watcher.close();
    vi.useRealTimers();
  }
});

it("keeps checking a done job until its leftover question is dealt with", async () => {
  const jobs = [makeJob({ state: "done", pendingInputReason: "Which one?" })];
  const onSession = vi.fn<() => Promise<void>>().mockResolvedValue();
  const watcher = new SessionWatcher({
    jobs: () => jobs,
    runners: { rex: makeRunner({ show: async () => "gone" }) },
    onSession,
    recheckAt: () => undefined,
    log: () => {},
  });

  vi.useFakeTimers();

  try {
    await watcher.poll();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(onSession.mock.calls.length).toBeGreaterThan(1);
  } finally {
    await watcher.close();
    vi.useRealTimers();
  }
});
