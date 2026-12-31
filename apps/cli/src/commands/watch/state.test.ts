import { isJobRow, jobTree, type JobSummary, type TreeRow } from "@openmill/core";
import { describe, expect, it } from "vitest";
import {
  fitFrame,
  initialWatchState,
  jobKey,
  moveSelection,
  parseKeys,
  selectedJob,
  syncWatchState,
  toggleDetail,
  unavailableReason,
  visibleWindow,
} from "./state.ts";

function makeJob(overrides: Partial<JobSummary> = {}): JobSummary {
  const repo = overrides.repo ?? "/repos/app";

  return {
    id: "eng-1",
    repo,
    repoId: overrides.repoId ?? repo,
    state: "running",
    reason: null,
    runner: "rex",
    workerId: null,
    workerName: null,
    pendingAction: null,
    threadId: "thr_1",
    sessionLabel: null,
    threadLink: null,
    prUrl: "https://github.com/org/app/pull/1",
    prTitle: null,
    dependsOn: [],
    parentId: null,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

function rows(count: number): TreeRow[] {
  return jobTree(Array.from({ length: count }, (_, index) => makeJob({ id: `eng-${index}` })));
}

describe("parseKeys", () => {
  it("parses CSI and SS3 arrow keys, vim keys, and actions", () => {
    expect(parseKeys("\x1b[A")).toEqual([{ kind: "move", delta: -1 }]);
    expect(parseKeys("\x1b[B")).toEqual([{ kind: "move", delta: 1 }]);
    expect(parseKeys("\x1bOA\x1bOB")).toEqual([
      { kind: "move", delta: -1 },
      { kind: "move", delta: 1 },
    ]);
    expect(parseKeys("jkioprc")).toEqual([
      { kind: "move", delta: 1 },
      { kind: "move", delta: -1 },
      { kind: "details" },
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
      { kind: "deny" },
      { kind: "deny" },
      { kind: "enter" },
      { kind: "enter" },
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

describe("tree-order selection", () => {
  it("moves through jobs in the order the tree shows them, across repos", () => {
    const listed = [
      makeJob({ id: "a", repo: "/repos/a" }),
      makeJob({ id: "x", repo: "/repos/b" }),
      makeJob({ id: "b", repo: "/repos/a" }),
      makeJob({ id: "a-child", repo: "/repos/a", dependsOn: ["a"], parentId: "a" }),
    ];
    const jobs = jobTree(listed)
      .filter(isJobRow)
      .map((row) => row.job);
    let state = syncWatchState(initialWatchState(), jobs);
    const visited = [selectedJob(state, jobs)?.id];

    for (let i = 0; i < 4; i += 1) {
      state = moveSelection(state, jobs, 1);
      visited.push(selectedJob(state, jobs)?.id);
    }

    expect(visited).toEqual(["a", "a-child", "b", "x", "x"]);
  });
});

describe("toggleDetail", () => {
  const jobs = [makeJob({ id: "eng-1" }), makeJob({ id: "eng-2" })];

  it("opens and closes, and stays open while the selection moves", () => {
    const open = toggleDetail(syncWatchState(initialWatchState(), jobs));

    expect(open.detailOpen).toBe(true);
    expect(moveSelection(open, jobs, 1).detailOpen).toBe(true);
    expect(syncWatchState(open, jobs).detailOpen).toBe(true);
    expect(toggleDetail(open).detailOpen).toBe(false);
  });

  it("stays closed with nothing selected and closes when the list empties", () => {
    const open = toggleDetail(syncWatchState(initialWatchState(), jobs));

    expect(toggleDetail(initialWatchState()).detailOpen).toBe(false);
    expect(syncWatchState(open, []).detailOpen).toBe(false);
  });
});

describe("visibleWindow", () => {
  it("keeps the selected row in view while scrolling down and up", () => {
    expect(visibleWindow(rows(10), 0, 0, 4)).toEqual({ start: 0, end: 4, scrollOffset: 0 });
    expect(visibleWindow(rows(10), 3, 0, 4)).toEqual({ start: 0, end: 4, scrollOffset: 0 });
    expect(visibleWindow(rows(10), 4, 0, 4)).toEqual({ start: 1, end: 5, scrollOffset: 1 });
    expect(visibleWindow(rows(10), 9, 1, 4)).toEqual({ start: 6, end: 10, scrollOffset: 6 });
    expect(visibleWindow(rows(10), 2, 6, 4)).toEqual({ start: 2, end: 6, scrollOffset: 2 });
  });

  it("returns the whole list when it fits or clamps offset when the list shrinks", () => {
    expect(visibleWindow(rows(3), 1, 3, 5)).toEqual({ start: 0, end: 3, scrollOffset: 0 });
    expect(visibleWindow(rows(6), 4, 8, 4)).toEqual({ start: 2, end: 6, scrollOffset: 2 });
  });

  it("brings a repo label back when scrolling up to the repo's first job", () => {
    // Row 0 is a label, then 3 jobs, then a label at row 4 and 3 more jobs.
    const twoRepos = jobTree(
      ["/repos/a", "/repos/b"].flatMap((repo) =>
        ["1", "2", "3"].map((id) => makeJob({ id, repo })),
      ),
    );

    expect(visibleWindow(twoRepos, 1, 3, 3)).toEqual({ start: 0, end: 3, scrollOffset: 0 });
    expect(visibleWindow(twoRepos, 5, 6, 2)).toEqual({ start: 4, end: 6, scrollOffset: 4 });
    // With room for one row, that row has to be the job.
    expect(visibleWindow(twoRepos, 5, 6, 1)).toEqual({ start: 5, end: 6, scrollOffset: 5 });
  });
});

describe("fitFrame", () => {
  const footer = "keys";
  const terminal = { rows: 12, columns: 40 };

  it("gives the table what the header, notes, and footer leave", () => {
    const frame = { terminal, detail: undefined, footer, hiddenNote: false };

    expect(fitFrame({ ...frame, tableRows: 9 }).maxRows).toBe(9);
    expect(fitFrame({ ...frame, tableRows: 10 }).maxRows).toBe(8);
    expect(fitFrame({ ...frame, tableRows: 9, hiddenNote: true }).maxRows).toBe(7);
  });

  it("reserves the detail panel, counting wrapped lines", () => {
    const detail = `branch\n${"x".repeat(41)}`;

    expect(fitFrame({ terminal, tableRows: 20, hiddenNote: false, detail, footer })).toEqual({
      maxRows: 5,
      detail,
    });
  });

  it("cuts the panel short before it pushes out the selected job", () => {
    const detail = "1\n2\n3\n4\n5";

    expect(
      fitFrame({
        terminal: { rows: 7, columns: 40 },
        tableRows: 20,
        hiddenNote: false,
        detail,
        footer,
      }),
    ).toEqual({ maxRows: 1, detail: "1\n2" });
  });
});

describe("unavailableReason", () => {
  it("reports missing PR", () => {
    const queued = makeJob({ state: "queued", threadId: null, threadLink: null, prUrl: null });

    expect(unavailableReason(queued, "open-pr")).toContain("no PR");
    expect(unavailableReason(makeJob(), "open-pr")).toBeNull();
  });

  it("distinguishes requeueable states including needs_input with and without a PR or thread", () => {
    expect(unavailableReason(makeJob({ state: "failed" }), "requeue")).toBeNull();
    expect(
      unavailableReason(makeJob({ state: "needs_input", prUrl: "https://gh/1" }), "requeue"),
    ).toBeNull();
    expect(unavailableReason(makeJob({ state: "needs_input", prUrl: null }), "requeue")).toBeNull();
    expect(
      unavailableReason(makeJob({ state: "needs_input", prUrl: null, threadId: null }), "requeue"),
    ).toContain("has no open PR yet");
    expect(unavailableReason(makeJob({ state: "running" }), "requeue")).toContain(
      "can't be requeued",
    );
  });

  it("points an awaiting_push job at git or its session instead of requeueing", () => {
    const job = makeJob({ state: "awaiting_push", prUrl: "https://gh/1" });

    expect(unavailableReason(job, "requeue")).toContain(
      "push the branch from git or ask the agent in its Rex session",
    );
    expect(
      unavailableReason({ ...job, sessionLabel: "openmill / #1 Fix bug" }, "requeue"),
    ).toContain("ask the agent in openmill / #1 Fix bug");
    expect(unavailableReason(job, "open-pr")).toBeNull();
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
