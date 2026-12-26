import type { Run } from "@openmill/db";
import { describe, expect, it } from "vitest";
import type { ThreadState } from "../runner/types.ts";
import { hasNewerTurn, recheckAt, turnStatus } from "./turns.ts";

const DELIVERED = 1_765_000_000_000;

function at(seconds: number): Date {
  return new Date(DELIVERED + seconds * 1_000);
}

function makeRun(overrides: Partial<Run> = {}): Run {
  return {
    id: 1,
    jobKey: 1,
    provider: "codex",
    model: null,
    effort: null,
    kind: "followup",
    trigger: null,
    gate: null,
    startSha: null,
    restack: null,
    threadId: "block-1",
    runnerRunId: null,
    statusAt: null,
    deliveredAt: at(0),
    startedAt: at(-5),
    endedAt: null,
    result: null,
    ...overrides,
  };
}

function makeThread(
  status: string,
  updatedAt: number | null,
  overrides: Partial<ThreadState> = {},
): ThreadState {
  return {
    threadId: "block-1",
    title: null,
    link: null,
    status,
    statusUpdatedAt: updatedAt === null ? null : at(updatedAt),
    activeRunId: null,
    latestRunId: null,
    pendingRequestCount: 0,
    pendingBackgroundTasks: 0,
    branch: null,
    worktreePath: null,
    linkedPullRequestUrl: null,
    error: null,
    ...overrides,
  };
}

const blocked = { pendingRequestCount: 1 };

describe("turnStatus with status times", () => {
  it.each([
    ["the previous turn's done", makeThread("done", -60), 1, "waiting"],
    ["the previous turn's question", makeThread("running", -60, blocked), 1, "waiting"],
    ["no status yet", makeThread("idle", null), 119, "waiting"],
    ["a newer done", makeThread("done", 1), 1, "settled"],
    ["a newer error", makeThread("error", 1), 1, "settled"],
    ["an early idle", makeThread("idle", 1), 15, "waiting"],
    ["an idle unchanged for 15 seconds", makeThread("idle", 1), 16, "settled"],
    ["a newer question", makeThread("running", 1, blocked), 1, "blocked"],
    ["a newer working", makeThread("running", 1), 600, "waiting"],
    ["background work", makeThread("done", 1, { pendingBackgroundTasks: 1 }), 600, "waiting"],
    ["no status for 2 minutes", makeThread("idle", null), 120, "never_started"],
    ["only an old done for 2 minutes", makeThread("done", -60), 120, "never_started"],
    ["an agent that never stopped working", makeThread("running", -60), 600, "waiting"],
  ])("reads %s", (_name, thread, now, expected) => {
    expect(turnStatus(makeRun(), thread, at(now).getTime())).toBe(expected);
  });

  it("measures a turn a human started from the status that resumed it", () => {
    const run = makeRun({ deliveredAt: null, startedAt: at(12), statusAt: at(10) });

    expect(turnStatus(run, makeThread("done", 11), at(13).getTime())).toBe("settled");
  });
});

describe("hasNewerTurn with status times", () => {
  it.each([
    ["the status already acted on", makeThread("done", 10), 60, false],
    ["a finished turn openmill never saw working", makeThread("done", 11), 11, true],
    ["an early idle", makeThread("idle", 11), 25, false],
    ["a settled idle", makeThread("idle", 11), 26, true],
    ["no status", makeThread("idle", null), 60, false],
  ])("reads %s", (_name, thread, now, expected) => {
    expect(hasNewerTurn(makeRun({ statusAt: at(10) }), thread, at(now).getTime())).toBe(expected);
  });

  it("ignores statuses from before a prompt whose turn was never seen", () => {
    expect(hasNewerTurn(makeRun(), makeThread("done", -60))).toBe(false);
    expect(hasNewerTurn(makeRun(), makeThread("done", 1))).toBe(true);
  });
});

describe("recheckAt", () => {
  it.each([
    ["an idle status about to settle", makeThread("idle", 5), 10, 20],
    ["an idle status that has settled", makeThread("idle", 5), 20, 120],
    ["a prompt nobody has started", makeThread("idle", null), 10, 120],
    ["a passed start limit", makeThread("idle", null), 120, undefined],
  ])("handles %s", (_name, thread, now, expected) => {
    expect(recheckAt(makeRun(), thread, at(now).getTime())).toBe(
      expected === undefined ? undefined : at(expected).getTime(),
    );
  });
});
