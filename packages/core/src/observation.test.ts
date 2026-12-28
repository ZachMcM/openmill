import { describe, expect, it } from "vitest";
import { prNotificationFor } from "./notifications.ts";
import {
  checksFinished,
  checksSucceeded,
  diffObservation,
  failingChecks,
  observe,
  type PrAuthor,
  type PrCheck,
  type PrObservation,
  type PrSnapshot,
} from "./observation.ts";

const done: PrCheck = { name: "ci", status: "COMPLETED", conclusion: "SUCCESS" };
const pending: PrCheck = { name: "ci", status: "IN_PROGRESS", conclusion: null };

function observation(patch: Partial<PrObservation> = {}): PrObservation {
  return {
    state: "OPEN",
    headSha: "a1",
    checks: { state: "PENDING", checks: [pending] },
    unresolvedThreads: [],
    heldThreads: [],
    latestReviewId: null,
    threadComments: {},
    changesRequestedReviewId: null,
    ...patch,
  };
}

const finished = { state: "SUCCESS", checks: [done] };

const owner = { login: "owner", association: "OWNER" };
const stranger = { login: "stranger", association: "NONE" };
const rabbit = { login: "Coderabbitai[bot]", association: "NONE" };

function thread(
  id: string,
  author: PrAuthor,
  latestAuthor = author,
  isResolved = false,
): PrSnapshot["threads"][number] {
  return {
    id,
    isResolved,
    author,
    latestAuthor,
    latestCommentId: `${id}-c1`,
    latestByViewer: latestAuthor === owner,
  };
}

function review(
  id: string,
  patch: Partial<PrSnapshot["reviews"][number]> = {},
): PrSnapshot["reviews"][number] {
  return {
    id,
    state: "CHANGES_REQUESTED",
    submittedAt: "2026-11-01T00:00:00Z",
    author: owner,
    body: "Rework the retry loop",
    ...patch,
  };
}

function snapshot(patch: Partial<PrSnapshot> = {}): PrSnapshot {
  return {
    state: "OPEN",
    isDraft: true,
    headSha: "a1",
    baseRef: "main",
    checks: { state: null, checks: [] },
    threads: [],
    reviews: [],
    ...patch,
  };
}

function requestedReviewId(...reviews: PrSnapshot["reviews"]): string | null {
  return observe(snapshot({ reviews }), []).changesRequestedReviewId;
}

describe("diffObservation", () => {
  it("reports merge, close, and reopen", () => {
    expect(diffObservation(observation(), observation({ state: "MERGED" }))).toEqual(["merged"]);
    expect(diffObservation(observation(), observation({ state: "CLOSED" }))).toEqual(["closed"]);
    expect(diffObservation(observation({ state: "CLOSED" }), observation())).toEqual(["reopened"]);
    expect(
      diffObservation(observation({ state: "CLOSED" }), observation({ state: "CLOSED" })),
    ).toEqual([]);
  });

  it("reports checks finishing once per head, and again after the head moves", () => {
    const before = observation({ checks: finished });

    expect(diffObservation(observation(), before)).toEqual(["checks_finished"]);
    expect(diffObservation(before, observation({ checks: finished }))).toEqual([]);
    expect(diffObservation(before, observation({ headSha: "b2" }))).toEqual(["head_moved"]);
    expect(diffObservation(before, observation({ headSha: "b2", checks: finished }))).toEqual([
      "head_moved",
      "checks_finished",
    ]);
  });

  it("reports a new review only when it leaves unresolved threads", () => {
    const reviewed = observation({ latestReviewId: "r1", unresolvedThreads: ["t1"] });

    expect(diffObservation(observation(), reviewed)).toEqual(["review_submitted"]);
    expect(diffObservation(reviewed, reviewed)).toEqual([]);
    expect(diffObservation(observation(), observation({ latestReviewId: "r1" }))).toEqual([]);
  });

  it("reports a new comment on an unresolved thread without a new review", () => {
    const before = observation({
      latestReviewId: "r1",
      unresolvedThreads: ["t1"],
      threadComments: { t1: "c1" },
    });

    expect(diffObservation(before, { ...before, threadComments: { t1: "c2" } })).toEqual([
      "review_submitted",
    ]);
    expect(diffObservation(before, { ...before, threadComments: {} })).toEqual([]);
  });

  it("reports a review that requests changes in its body", () => {
    const requested = observation({ latestReviewId: "r1", changesRequestedReviewId: "r1" });

    expect(diffObservation(observation(), requested)).toEqual(["review_submitted"]);
    expect(diffObservation(requested, requested)).toEqual([]);
    expect(diffObservation(requested, observation({ latestReviewId: "r1" }))).toEqual([]);
  });

  it("reports what is already true on the first observation", () => {
    expect(diffObservation(undefined, observation())).toEqual([]);
    expect(
      diffObservation(
        undefined,
        observation({
          state: "MERGED",
          checks: finished,
          latestReviewId: "r1",
          unresolvedThreads: ["t1"],
        }),
      ),
    ).toEqual(["merged", "checks_finished", "review_submitted"]);
  });

  it("ignores reviews and threads from untrusted authors", () => {
    const pr = snapshot({
      threads: [thread("t1", stranger), thread("t2", rabbit), thread("t3", owner, owner, true)],
      reviews: [
        review("r1", {
          state: "COMMENTED",
          author: { login: "maintainer", association: "MEMBER" },
        }),
        review("r2", {
          submittedAt: "2026-11-02T00:00:00Z",
          author: { login: "stranger", association: "CONTRIBUTOR" },
        }),
      ],
    });
    const untrustedOnly = { ...pr, threads: pr.threads.slice(0, 1) };

    expect(observe(pr, ["coderabbitai[bot]"])).toMatchObject({
      unresolvedThreads: ["t2"],
      latestReviewId: "r1",
      changesRequestedReviewId: null,
    });
    expect(diffObservation(undefined, observe(untrustedOnly, []))).toEqual([]);
  });
});

describe("untrusted thread replies", () => {
  it("holds a trusted thread whose latest reply is untrusted", () => {
    const pr = snapshot({ threads: [thread("t1", owner, stranger), thread("t2", owner)] });

    expect(observe(pr, [])).toMatchObject({
      unresolvedThreads: ["t1", "t2"],
      heldThreads: ["t1"],
      threadComments: { t2: "t2-c1" },
      viewerThreads: ["t2"],
    });
  });

  it("leaves out a draft comment without holding its thread", () => {
    const pr = snapshot({ threads: [{ ...thread("t1", owner), latestCommentId: null }] });

    expect(observe(pr, [])).toMatchObject({
      unresolvedThreads: ["t1"],
      heldThreads: [],
      threadComments: {},
    });
  });

  it("does not let a trusted reply adopt an untrusted thread", () => {
    expect(observe(snapshot({ threads: [thread("t1", stranger, owner)] }), [])).toMatchObject({
      unresolvedThreads: [],
      heldThreads: [],
    });
  });
});

describe("reviews that request changes", () => {
  it("picks the newest one with a body", () => {
    const later = { submittedAt: "2026-11-02T00:00:00Z" };

    expect(requestedReviewId(review("r2", later), review("r1"))).toBe("r2");
    expect(requestedReviewId(review("r1"), review("r2", { ...later, body: " \n" }))).toBe("r1");
    expect(requestedReviewId(review("r1"), review("r2", { ...later, state: "COMMENTED" }))).toBe(
      "r1",
    );
  });

  it("drops one its own author approved after", () => {
    const approval = { state: "APPROVED", submittedAt: "2026-11-02T00:00:00Z", body: "" };
    const maintainer = { login: "maintainer", association: "MEMBER" };

    expect(requestedReviewId(review("r1"), review("r2", approval))).toBeNull();
    expect(requestedReviewId(review("r1"), review("r2", { ...approval, author: maintainer }))).toBe(
      "r1",
    );
    expect(
      requestedReviewId(
        review("r1", approval),
        review("r2", { submittedAt: "2026-11-03T00:00:00Z" }),
      ),
    ).toBe("r2");
  });
});

describe("large check matrices", () => {
  const visible = { state: "SUCCESS", checks: [done], total: 1 };

  it("trusts the visible checks when every check was fetched", () => {
    expect(checksSucceeded(visible)).toBe(true);
  });

  it("does not report success when unseen checks fail the rollup", () => {
    const checks = { ...visible, state: "FAILURE", total: 140 };

    expect(checksSucceeded(checks)).toBe(false);
    expect(prNotificationFor("done", observation({ checks }))).toBeNull();
  });

  it("waits for unseen checks that are still pending", () => {
    const checks = { ...visible, state: "PENDING", total: 140 };

    expect(checksFinished(checks)).toBe(false);
    expect(diffObservation(observation(), observation({ checks }))).toEqual([]);
  });

  it("reports success when the rollup of a large matrix passed", () => {
    const checks = { ...visible, total: 140 };

    expect(checksSucceeded(checks)).toBe(true);
    expect(prNotificationFor("done", observation({ checks }))).toBe("ready_for_review");
  });
});

describe("cancelled checks", () => {
  const cancelled: PrCheck = { name: "ci", status: "COMPLETED", conclusion: "CANCELLED" };
  const failure: PrCheck = { name: "ci", status: "COMPLETED", conclusion: "FAILURE" };

  it("ignores a cancelled run that a passing run of the same check replaced", () => {
    const checks = { state: "SUCCESS", checks: [cancelled, done] };

    expect(failingChecks(checks)).toEqual([]);
    expect(checksSucceeded(checks)).toBe(true);
  });

  it("reports a replacing run's failure once", () => {
    expect(failingChecks({ state: "FAILURE", checks: [cancelled, failure] })).toEqual(["ci"]);
  });

  it("treats a cancelled run with no replacement as unfinished", () => {
    const checks = { state: "FAILURE", checks: [cancelled] };

    expect(failingChecks(checks)).toEqual([]);
    expect(checksSucceeded(checks)).toBe(false);
  });
});
