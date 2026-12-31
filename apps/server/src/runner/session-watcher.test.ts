import { insertJob, openDb, type Db } from "@openmill/db";
import { expect, it, vi } from "vitest";
import { SessionWatcher } from "./session-watcher.ts";
import type { Runner, SessionLookup, WatchListener } from "./types.ts";

function addRunningJob(db: Db): void {
  insertJob(db, {
    id: "job-1",
    repoPath: "/repo",
    targetKind: "prompt",
    targetRef: "fix the bug",
    branchName: "openmill/job-1",
    worktreePath: "/worktree",
    runner: "rex",
    state: "running",
    threadId: "block-1",
  });
}

it("checks once more after wakes that arrive during a check", async () => {
  const db = openDb(":memory:");

  addRunningJob(db);

  const firstCheck = Promise.withResolvers<SessionLookup>();
  const show = vi
    .fn<Runner["show"]>()
    .mockReturnValueOnce(firstCheck.promise)
    .mockResolvedValue("gone");
  const watcher = new SessionWatcher({
    db,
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
    db.close();
    vi.useRealTimers();
  }
});

it("polls often until events connect, and again when they stop or a read fails", async () => {
  const db = openDb(":memory:");

  addRunningJob(db);

  const show = vi.fn<Runner["show"]>().mockResolvedValue("gone");
  let listener!: WatchListener;
  const watcher = new SessionWatcher({
    db,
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
    db.close();
    vi.useRealTimers();
  }
});
