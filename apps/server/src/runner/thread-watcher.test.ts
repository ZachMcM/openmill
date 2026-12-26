import type { Job } from "@openmill/db";
import { expect, it, vi } from "vitest";
import { ThreadWatcher, type TrackedJob } from "./thread-watcher.ts";
import type { Runner } from "./types.ts";

it("checks once more after wakes that arrive during a check", async () => {
  const job = {
    key: 1,
    id: "job-1",
    runner: "rex",
    repoPath: "/repo",
    state: "running",
    threadId: "block-1",
  } as Job as TrackedJob;
  const firstCheck = Promise.withResolvers<undefined>();
  const show = vi
    .fn<Runner["show"]>()
    .mockReturnValueOnce(firstCheck.promise)
    .mockResolvedValue("gone");
  const watcher = new ThreadWatcher({
    runnerFor: () => ({ displayName: "Rex", list: async () => [], show }) as unknown as Runner,
    jobs: () => [job],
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
    vi.useRealTimers();
  }
});
