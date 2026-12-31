import { describe, expect, it } from "vitest";
import {
  conflictAttempts,
  decideFollowup,
  editTurnOutcome,
  followupOutcome,
  followupAttempts,
  pushModeFor,
  recordReplies,
  triggerCleared,
  type FollowupInput,
  type FollowupTrigger,
  type PastRun,
} from "./followups.ts";
import type { PrCheck, PrObservation } from "./observation.ts";

const passed: PrCheck = { name: "lint", status: "COMPLETED", conclusion: "SUCCESS" };
const failed: PrCheck = { name: "test", status: "COMPLETED", conclusion: "FAILURE" };
const running: PrCheck = { name: "test", status: "IN_PROGRESS", conclusion: null };

function observation(patch: Partial<PrObservation> = {}): PrObservation {
  return {
    state: "OPEN",
    headSha: "h1",
    checks: { state: "SUCCESS", checks: [passed] },
    unresolvedThreads: [],
    heldThreads: [],
    latestReviewId: null,
    threadComments: {},
    changesRequestedReviewId: null,
    ...patch,
  };
}

const reviewed = observation({
  latestReviewId: "r1",
  unresolvedThreads: ["t1"],
  threadComments: { t1: "c1" },
});
const changesRequested = observation({ latestReviewId: "r1", changesRequestedReviewId: "r1" });
const red = observation({ checks: { state: "FAILURE", checks: [passed, failed] } });

function decide(patch: Partial<FollowupInput>) {
  return decideFollowup({ state: "done", observation: red, runs: [], attempts: 3, ...patch });
}

function followup(trigger: Partial<FollowupTrigger>): PastRun {
  return {
    kind: "followup",
    trigger: { reviewId: null, threads: [], checks: [], headSha: "h1", ...trigger },
  };
}

describe("decideFollowup", () => {
  it("runs for a trusted review with unresolved threads", () => {
    expect(decide({ observation: reviewed })).toEqual({
      action: "run",
      trigger: {
        reviewId: "r1",
        threads: ["t1"],
        checks: [],
        headSha: "h1",
        threadComments: { t1: "c1" },
        changesRequestedReviewId: null,
      },
    });
    // Covers a CHANGES_REQUESTED review with no body and no threads too.
    expect(decide({ observation: observation({ latestReviewId: "r1" }) })).toEqual({
      action: "none",
    });
  });

  it("runs for finished CI with a failed check", () => {
    expect(decide({})).toMatchObject({
      action: "run",
      trigger: { reviewId: null, threads: [], checks: ["test"], headSha: "h1" },
    });
    expect(
      decide({ observation: observation({ checks: { state: null, checks: [passed, running] } }) }),
    ).toEqual({ action: "none" });
  });

  it("covers a review and failed CI in one run", () => {
    expect(decide({ observation: { ...reviewed, checks: red.checks } })).toMatchObject({
      action: "run",
      trigger: { reviewId: "r1", threads: ["t1"], checks: ["test"], headSha: "h1" },
    });
  });

  it("skips what an earlier follow-up already took on", () => {
    expect(decide({ runs: [followup({ checks: ["test"] })] })).toEqual({ action: "none" });
    expect(decide({ runs: [{ kind: "feature", trigger: null }] }).action).toBe("run");
  });

  it("skips threads held for a trusted reply", () => {
    const held = {
      ...reviewed,
      unresolvedThreads: ["t1", "t2"],
      heldThreads: ["t1"],
      threadComments: { t2: "c2" },
    };

    expect(decide({ observation: held })).toMatchObject({
      action: "run",
      trigger: { reviewId: "r1", threads: ["t2"], checks: [], headSha: "h1" },
    });
    expect(
      decide({ observation: { ...held, heldThreads: ["t1", "t2"], threadComments: {} } }),
    ).toEqual({ action: "none" });
  });

  it("keeps threads handled when the run that took them on didn't record comments", () => {
    const runs = [followup({ reviewId: "r1", threads: ["t1"] })];

    const replied = { ...reviewed, latestReviewId: "r2", threadComments: { t1: "c2" } };

    expect(decide({ observation: replied, runs })).toEqual({ action: "none" });
    expect(
      decide({
        observation: {
          ...replied,
          unresolvedThreads: ["t1", "t2"],
          threadComments: { t1: "c2", t2: "c3" },
        },
        runs,
      }),
    ).toMatchObject({ action: "run", trigger: { reviewId: "r2", threads: ["t2"] } });
  });

  it("runs again when a trusted reviewer replies on a handled thread", () => {
    const runs = [followup({ reviewId: "r1", threads: ["t1"], threadComments: { t1: "c1" } })];

    expect(decide({ observation: reviewed, runs })).toEqual({ action: "none" });
    expect(decide({ observation: { ...reviewed, latestReviewId: "r2" }, runs })).toEqual({
      action: "none",
    });
    expect(decide({ observation: { ...reviewed, threadComments: { t1: "c2" } }, runs })).toEqual({
      action: "run",
      trigger: {
        reviewId: "r1",
        threads: ["t1"],
        checks: [],
        headSha: "h1",
        threadComments: { t1: "c2" },
        changesRequestedReviewId: null,
      },
    });
  });

  it("ignores the agent's own reply but not a reviewer's reply during the run", () => {
    const trigger: FollowupTrigger = {
      reviewId: "r1",
      threads: ["t1"],
      checks: [],
      headSha: "h1",
      threadComments: { t1: "c1" },
    };
    const replied = { ...reviewed, latestReviewId: "r2", threadComments: { t1: "c2" } };
    const after = (viewerThreads: string[]) =>
      decide({
        observation: replied,
        runs: [
          { kind: "followup", trigger: recordReplies(trigger, { ...replied, viewerThreads }) },
        ],
      }).action;

    expect(after(["t1"])).toBe("none");
    expect(after([])).toBe("run");
  });

  it("waits for a draft comment to be submitted", () => {
    const draft = { ...reviewed, threadComments: {} };

    expect(decide({ observation: draft })).toEqual({ action: "none" });
    expect(decide({ observation: { ...draft, latestReviewId: null } })).toEqual({ action: "none" });
  });

  it("runs once for a review that requests changes in its body", () => {
    const decision = decide({ observation: changesRequested });

    expect(decision).toMatchObject({
      action: "run",
      trigger: { reviewId: "r1", threads: [], checks: [], changesRequestedReviewId: "r1" },
    });

    for (const trigger of [
      { reviewId: "r1", changesRequestedReviewId: "r1" },
      { reviewId: "r1", threads: ["t1"] },
    ]) {
      expect(decide({ observation: changesRequested, runs: [followup(trigger)] })).toEqual({
        action: "none",
      });
    }
  });

  it("ignores CI results for a head the branch has moved past", () => {
    expect(decide({ staleHead: "h1" })).toEqual({ action: "none" });
    expect(decide({ staleHead: "h0" }).action).toBe("run");
  });

  it("starts nothing for jobs outside done, and picks up again once done", () => {
    for (const state of ["running", "queued", "awaiting_push", "needs_input"] as const) {
      expect(decide({ state })).toEqual({ action: "none" });
    }

    expect(decide({ observation: { ...red, state: "MERGED" } })).toEqual({ action: "none" });
  });

  it("gives up after the configured attempts on the same problem", () => {
    const runs = [
      followup({ checks: ["test"], headSha: "h0" }),
      followup({ checks: ["test"], headSha: "h01" }),
    ];

    expect(decide({ runs }).action).toBe("run");
    expect(decide({ runs, attempts: 2 })).toEqual({
      action: "exhausted",
      reason: "2 follow-up runs didn't fix failing checks test",
    });
  });
});

describe("followupAttempts", () => {
  const trigger: FollowupTrigger = { reviewId: null, threads: [], checks: ["test"], headSha: "h3" };

  it("counts consecutive runs on the same failure", () => {
    expect(
      followupAttempts(
        [
          followup({ checks: ["test"], headSha: "h1" }),
          followup({ checks: ["test"], headSha: "h2" }),
        ],
        trigger,
      ),
    ).toBe(2);
  });

  it("resets when the set of failing checks and threads changes", () => {
    expect(
      followupAttempts(
        [
          followup({ checks: ["test"], headSha: "h1" }),
          followup({ checks: ["test", "lint"], headSha: "h2" }),
        ],
        trigger,
      ),
    ).toBe(0);
    expect(
      followupAttempts(
        [followup({ checks: ["test"], headSha: "h1" }), { kind: "feature", trigger: null }],
        trigger,
      ),
    ).toBe(0);
  });

  it("doesn't count a resumed run as another attempt", () => {
    const run = followup({ checks: ["test"], headSha: "h1" });

    expect(followupAttempts([run, run], trigger)).toBe(1);
  });
});

function reconcile(startSha: string, baseSha?: string): PastRun {
  return {
    kind: "restack",
    trigger: null,
    startSha,
    restack: { base: "main", cut: "c1", ...(baseSha ? { baseSha } : {}) },
  };
}

describe("conflictAttempts", () => {
  it("counts consecutive runs against the same base commit", () => {
    expect(conflictAttempts([reconcile("h1", "b1"), reconcile("h2", "b1")], "main", "b1")).toBe(2);
  });

  it("stops at a run against another base commit or a follow-up", () => {
    expect(conflictAttempts([reconcile("h1", "b1"), reconcile("h2", "b2")], "main", "b1")).toBe(0);
    expect(
      conflictAttempts([reconcile("h1", "b1"), followup({}), reconcile("h2", "b1")], "main", "b1"),
    ).toBe(1);
  });

  it("ignores parent-merge restacks and resumed runs", () => {
    expect(conflictAttempts([reconcile("h1"), reconcile("h2")], "main", "b1")).toBe(0);
    expect(conflictAttempts([reconcile("h1", "b1"), reconcile("h1", "b1")], "main", "b1")).toBe(1);
  });
});

describe("pushModeFor", () => {
  const both: FollowupTrigger = {
    reviewId: "r1",
    threads: ["t1"],
    checks: ["test"],
    headSha: "h1",
  };
  const ciOnly: FollowupTrigger = { ...both, reviewId: null, threads: [] };

  it("waits when either gate covering the run says wait", () => {
    expect(pushModeFor(both, { review_push: "wait", ci_push: "auto" })).toBe("wait");
    expect(pushModeFor(both, { review_push: "auto", ci_push: "wait" })).toBe("wait");
    expect(pushModeFor(both, { review_push: "auto", ci_push: "auto" })).toBe("auto");
    expect(pushModeFor(ciOnly, { review_push: "wait", ci_push: "auto" })).toBe("auto");
    expect(
      pushModeFor(
        { ...ciOnly, checks: [], changesRequestedReviewId: "r1" },
        { review_push: "wait", ci_push: "auto" },
      ),
    ).toBe("wait");
  });
});

describe("followupOutcome", () => {
  const pushed = { progressed: true, unpushed: false, dirty: false };

  it("finishes when every new commit is pushed and the worktree is clean", () => {
    expect(followupOutcome(pushed, true)).toBe("done");
    expect(followupOutcome(pushed, false)).toBe("done");
  });

  it("waits for approval when a gated run has unpushed commits", () => {
    expect(followupOutcome({ ...pushed, unpushed: true }, true)).toBe("awaiting_push");
  });

  it("asks a human when nothing usable was committed or pushed", () => {
    for (const branch of [
      { ...pushed, progressed: false },
      { ...pushed, dirty: true },
      { ...pushed, unpushed: true },
    ]) {
      expect(followupOutcome(branch, false)).toBe("needs_input");
    }

    expect(followupOutcome({ ...pushed, progressed: false }, true)).toBe("needs_input");
  });
});

describe("editTurnOutcome", () => {
  const clean = { progressed: false, unpushed: false, dirty: false };

  it("finishes a clean, pushed branch whether or not the turn committed", () => {
    expect(editTurnOutcome(clean)).toBe("done");
    expect(editTurnOutcome({ ...clean, progressed: true })).toBe("done");
  });

  it("waits for a push once everything is committed, and asks a human before that", () => {
    const unpushed = { ...clean, progressed: true, unpushed: true };

    expect(editTurnOutcome(unpushed)).toBe("awaiting_push");
    expect(editTurnOutcome({ ...unpushed, dirty: true })).toBe("needs_input");
    expect(editTurnOutcome({ ...clean, dirty: true })).toBe("needs_input");
  });
});

describe("triggerCleared", () => {
  const trigger: FollowupTrigger = {
    reviewId: "r1",
    threads: ["t1"],
    checks: ["test"],
    headSha: "h1",
  };

  it("is true once the trigger's checks pass and its threads are resolved", () => {
    expect(triggerCleared(trigger, observation({ unresolvedThreads: ["t2"] }))).toBe(true);
  });

  it("is false while a trigger check still fails or a trigger thread is open", () => {
    expect(triggerCleared(trigger, red)).toBe(false);
    expect(
      triggerCleared(trigger, observation({ checks: { state: "PENDING", checks: [running] } })),
    ).toBe(false);
    expect(triggerCleared(trigger, observation({ unresolvedThreads: ["t1"] }))).toBe(false);
  });

  it("keeps a review body open until a newer review replaces it or the PR closes", () => {
    const body: FollowupTrigger = {
      reviewId: "r1",
      threads: [],
      checks: [],
      headSha: "h1",
      changesRequestedReviewId: "r1",
    };

    expect(triggerCleared(body, changesRequested)).toBe(false);
    expect(triggerCleared(body, { ...changesRequested, changesRequestedReviewId: "r2" })).toBe(
      true,
    );
    expect(triggerCleared(body, { ...changesRequested, state: "CLOSED" })).toBe(true);
  });
});
