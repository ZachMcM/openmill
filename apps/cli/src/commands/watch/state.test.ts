import type { JobSummary } from "@openmill/core";
import { describe, expect, it } from "vitest";
import {
  initialWatchState,
  jobKey,
  moveSelection,
  parseKeys,
  selectedJob,
  syncWatchState,
  unavailableReason,
  visibleWindow,
} from "./state.ts";

function makeJob(overrides: Partial<JobSummary> = {}): JobSummary {
  return {
    id: "eng-1",
    repo: "/repos/app",
    state: "running",
    reason: null,
    runner: "t3",
    threadId: "thr_1",
    threadLink: "t3://thread/thr_1",
    prUrl: "https://github.com/org/app/pull/1",
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

describe("parseKeys", () => {
  it("parses CSI and SS3 arrow keys, vim keys, and actions", () => {
    expect(parseKeys("\x1b[A")).toEqual([{ kind: "move", delta: -1 }]);
    expect(parseKeys("\x1b[B")).toEqual([{ kind: "move", delta: 1 }]);
    expect(parseKeys("\x1bOA\x1bOB")).toEqual([
      { kind: "move", delta: -1 },
      { kind: "move", delta: 1 },
    ]);
    expect(parseKeys("jkoprc")).toEqual([
      { kind: "move", delta: 1 },
      { kind: "move", delta: -1 },
      { kind: "action", action: "open-thread" },
      { kind: "action", action: "open-pr" },
      { kind: "action", action: "requeue" },
      { kind: "action", action: "cancel" },
    ]);
  });

  it("ignores unrelated escape sequences without triggering single-key actions", () => {
    // Left/right arrows, PageUp, SGR mouse, focus events, and Alt+key must not leak into actions.
    expect(parseKeys("\x1b[C\x1b[D\x1b[5~\x1b[<0;10;20M\x1b[O\x1bq\x1bc")).toEqual([]);
  });

  it("distinguishes standalone escape, confirmation keys, and quit keys", () => {
    expect(parseKeys("\x1b")).toEqual([{ kind: "dismiss" }]);
    expect(parseKeys("\x1b\x1b")).toEqual([{ kind: "dismiss" }, { kind: "dismiss" }]);
    expect(parseKeys("yYnN\r\nq\x03")).toEqual([
      { kind: "confirm" },
      { kind: "confirm" },
      { kind: "dismiss" },
      { kind: "dismiss" },
      { kind: "dismiss" },
      { kind: "dismiss" },
      { kind: "quit" },
      { kind: "quit" },
    ]);
  });
});

describe("syncWatchState", () => {
  const jobA = makeJob({ id: "eng-1", repo: "/repos/a" });
  const jobB = makeJob({ id: "eng-2", repo: "/repos/a" });
  const jobOtherRepo = makeJob({ id: "eng-1", repo: "/repos/b" });

  it("selects the first job when jobs appear and keeps it anchored across reorders", () => {
    let state = syncWatchState(initialWatchState(), [jobA, jobB]);

    expect(selectedJob(state, [jobA, jobB])).toEqual(jobA);

    state = moveSelection(state, [jobA, jobB], 1);
    expect(selectedJob(state, [jobA, jobB])).toEqual(jobB);

    // Reorder: jobB moves to index 0, selection stays on jobB.
    state = syncWatchState(state, [jobB, jobA]);
    expect(state.selectedIndex).toBe(0);
    expect(selectedJob(state, [jobB, jobA])).toEqual(jobB);
  });

  it("distinguishes jobs with the same id in different repos", () => {
    const jobs = [jobA, jobOtherRepo];
    let state = syncWatchState(initialWatchState(), jobs);

    state = moveSelection(state, jobs, 1);
    expect(selectedJob(state, jobs)).toEqual(jobOtherRepo);

    const reordered = [jobOtherRepo, jobA];

    state = syncWatchState(state, reordered);
    expect(state.selectedIndex).toBe(0);
    expect(selectedJob(state, reordered)).toEqual(jobOtherRepo);
  });

  it("clamps index when the selected job disappears and clears selection on empty list", () => {
    let state = syncWatchState(initialWatchState(), [jobA, jobB]);

    state = moveSelection(state, [jobA, jobB], 1);
    state = syncWatchState(state, [jobA]);
    expect(state.selectedIndex).toBe(0);
    expect(selectedJob(state, [jobA])).toEqual(jobA);

    state = syncWatchState(state, []);
    expect(state.selectedKey).toBeNull();
    expect(selectedJob(state, [])).toBeUndefined();
  });

  it("clears pending cancel confirmation if the job vanishes or becomes non-cancellable", () => {
    let state = syncWatchState(initialWatchState(), [jobA, jobB]);

    state = { ...state, confirmCancelKey: jobKey(jobB) };
    expect(syncWatchState(state, [jobA, jobB]).confirmCancelKey).toBe(jobKey(jobB));

    const mergedB = makeJob({ id: "eng-2", repo: "/repos/a", state: "merged" });

    expect(syncWatchState(state, [jobA, mergedB]).confirmCancelKey).toBeNull();
    expect(syncWatchState(state, [jobA]).confirmCancelKey).toBeNull();
  });
});

describe("visibleWindow", () => {
  it("keeps the selected row in view while scrolling down and up", () => {
    expect(visibleWindow(0, 0, 10, 4)).toEqual({ start: 0, end: 4, scrollOffset: 0 });
    expect(visibleWindow(3, 0, 10, 4)).toEqual({ start: 0, end: 4, scrollOffset: 0 });
    expect(visibleWindow(4, 0, 10, 4)).toEqual({ start: 1, end: 5, scrollOffset: 1 });
    expect(visibleWindow(9, 1, 10, 4)).toEqual({ start: 6, end: 10, scrollOffset: 6 });
    expect(visibleWindow(2, 6, 10, 4)).toEqual({ start: 2, end: 6, scrollOffset: 2 });
  });

  it("returns the whole list when it fits or clamps offset when the list shrinks", () => {
    expect(visibleWindow(1, 3, 3, 5)).toEqual({ start: 0, end: 3, scrollOffset: 0 });
    expect(visibleWindow(4, 8, 6, 4)).toEqual({ start: 2, end: 6, scrollOffset: 2 });
  });
});

describe("unavailableReason", () => {
  it("reports missing thread or PR", () => {
    const queued = makeJob({ state: "queued", threadId: null, threadLink: null, prUrl: null });

    expect(unavailableReason(queued, "open-thread")).toContain("no T3 Code thread");
    expect(unavailableReason(queued, "open-pr")).toContain("no PR");
    expect(
      unavailableReason(makeJob({ threadId: null, threadLink: "t3://x" }), "open-thread"),
    ).toBeNull();
  });

  it("distinguishes requeueable states including needs_input with and without a PR", () => {
    expect(unavailableReason(makeJob({ state: "failed" }), "requeue")).toBeNull();
    expect(unavailableReason(makeJob({ state: "awaiting_push" }), "requeue")).toBeNull();
    expect(
      unavailableReason(makeJob({ state: "needs_input", prUrl: "https://gh/1" }), "requeue"),
    ).toBeNull();
    expect(unavailableReason(makeJob({ state: "needs_input", prUrl: null }), "requeue")).toContain(
      "open its T3 Code thread",
    );
    expect(unavailableReason(makeJob({ state: "running" }), "requeue")).toContain(
      "can't be requeued",
    );
  });

  it("disallows cancelling terminal states", () => {
    expect(unavailableReason(makeJob({ state: "running" }), "cancel")).toBeNull();
    expect(unavailableReason(makeJob({ state: "merged" }), "cancel")).toContain(
      "can't be cancelled",
    );
    expect(unavailableReason(makeJob({ state: "cancelled" }), "cancel")).toContain(
      "can't be cancelled",
    );
  });
});
