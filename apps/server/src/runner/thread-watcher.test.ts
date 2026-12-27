import { insertJob, openDb } from "@openmill/db";
import { expect, it, vi } from "vitest";
import { ThreadWatcher } from "./thread-watcher.ts";
import type { Runner } from "./types.ts";

it("checks once more after wakes that arrive during a check", async () => {
  const db = openDb(":memory:");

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

  const firstCheck = Promise.withResolvers<undefined>();
  const show = vi
    .fn<Runner["show"]>()
    .mockReturnValueOnce(firstCheck.promise)
    .mockResolvedValue("gone");
  const watcher = new ThreadWatcher({
    db,
    runners: { rex: { displayName: "Rex", list: async () => [], show } as unknown as Runner },
    onThread: async () => {},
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

    firstCheck.resolve(undefined);
    await polling;
    await vi.advanceTimersByTimeAsync(100);
    expect(show).toHaveBeenCalledTimes(2);
  } finally {
    await watcher.close();
    db.close();
    vi.useRealTimers();
  }
});
