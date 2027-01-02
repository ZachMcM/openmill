import type { StateRun } from "@openmill/core";
import { describe, expect, it } from "vitest";
import type { SessionState } from "../runner/types.ts";
import { hasNewerTurn, recheckAt, turnStatus } from "./turns.ts";

const DELIVERED = 1_765_000_000_000;

function at(seconds: number): Date {
  return new Date(DELIVERED + seconds * 1_000);
}

function makeRun(overrides: Partial<StateRun> = {}): StateRun {
  return {
    id: 1,
    jobKey: 1,
    agent: "codex",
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
    deliveredAt: at(0).getTime(),
    startedAt: at(-5).getTime(),
    endedAt: null,
    result: null,
    ...overrides,
  };
}

function makeSession(
  status: SessionState["status"],
  updatedAt: number | null,
  overrides: Partial<SessionState> = {},
): SessionState {
  return {
    threadId: "block-1",
    status,
    statusUpdatedAt: updatedAt === null ? null : at(updatedAt),
    pendingRequestCount: 0,
    pendingBackgroundTasks: 0,
    error: null,
    ...overrides,
  };
}

const blocked = { pendingRequestCount: 1 };

describe("turnStatus", () => {
  it.each([
    ["the previous turn's done", makeSession("done", -60), 1, "waiting"],
    ["the previous turn's question", makeSession("running", -60, blocked), 1, "waiting"],
    ["no status yet", makeSession("idle", null), 119, "waiting"],
    ["a newer done", makeSession("done", 1), 1, "settled"],
    ["a newer error", makeSession("error", 1), 1, "settled"],
    ["an early idle", makeSession("idle", 1), 15, "waiting"],
    ["an idle unchanged for 15 seconds", makeSession("idle", 1), 16, "settled"],
    ["a newer question", makeSession("running", 1, blocked), 1, "blocked"],
    ["a newer working", makeSession("running", 1), 600, "waiting"],
    ["background work", makeSession("done", 1, { pendingBackgroundTasks: 1 }), 600, "waiting"],
    ["no status for 2 minutes", makeSession("idle", null), 120, "never_started"],
    ["only an old done for 2 minutes", makeSession("done", -60), 120, "never_started"],
    ["an agent that never stopped working", makeSession("running", -60), 600, "waiting"],
  ])("reads %s", (_name, session, now, expected) => {
    expect(turnStatus(makeRun(), session, at(now).getTime())).toBe(expected);
  });

  it("measures a turn a human started from the status that resumed it", () => {
    const run = makeRun({
      deliveredAt: null,
      startedAt: at(12).getTime(),
      statusAt: at(10).getTime(),
    });

    expect(turnStatus(run, makeSession("done", 11), at(13).getTime())).toBe("settled");
  });
});

describe("hasNewerTurn", () => {
  it.each([
    ["the status already acted on", makeSession("done", 10), 60, false],
    ["a finished turn openmill never saw working", makeSession("done", 11), 11, true],
    ["an early idle", makeSession("idle", 11), 25, false],
    ["a settled idle", makeSession("idle", 11), 26, true],
    ["no status", makeSession("idle", null), 60, false],
  ])("reads %s", (_name, session, now, expected) => {
    expect(hasNewerTurn(makeRun({ statusAt: at(10).getTime() }), session, at(now).getTime())).toBe(
      expected,
    );
  });

  it("ignores statuses from before a prompt whose turn was never seen", () => {
    expect(hasNewerTurn(makeRun(), makeSession("done", -60))).toBe(false);
    expect(hasNewerTurn(makeRun(), makeSession("done", 1))).toBe(true);
  });
});

describe("recheckAt", () => {
  it.each([
    ["an idle status about to settle", makeSession("idle", 5), 10, 20],
    ["an idle status that has settled", makeSession("idle", 5), 20, 120],
    ["a prompt nobody has started", makeSession("idle", null), 10, 120],
    ["a passed start limit", makeSession("idle", null), 120, undefined],
  ])("handles %s", (_name, session, now, expected) => {
    expect(recheckAt(makeRun(), session, at(now).getTime())).toBe(
      expected === undefined ? undefined : at(expected).getTime(),
    );
  });
});

describe("opaque turn IDs", () => {
  const run = makeRun({ runnerRunId: "expected" });
  const now = at(1).getTime();

  it("only settles the delivered turn and detects a different turn afterwards", () => {
    const same = makeSession("done", null, { turnId: "expected" });
    const other = makeSession("done", null, { turnId: "other" });

    expect(turnStatus(run, same, now)).toBe("settled");
    expect(turnStatus(run, other, now)).toBe("waiting");
    expect(turnStatus(run, other, at(120).getTime())).toBe("never_started");
    expect(hasNewerTurn(run, same)).toBe(false);
    expect(hasNewerTurn(run, other)).toBe(true);
    expect(turnStatus(run, { ...same, ...blocked }, now)).toBe("blocked");
  });

  it("does not credit the previous completed turn to a delivery without an ID", () => {
    const previous = makeSession("done", null, { turnId: "previous" });

    expect(turnStatus(makeRun(), previous, now)).toBe("waiting");
    expect(turnStatus(makeRun(), previous, at(120).getTime())).toBe("never_started");
    expect(hasNewerTurn(makeRun(), previous)).toBe(false);
  });
  it("prefers timestamps when both are present", () => {
    const stale = makeSession("done", -1, { turnId: "expected" });
    const fresh = makeSession("done", 1, { turnId: "other" });

    expect(turnStatus(run, stale, now)).toBe("waiting");
    expect(turnStatus(run, fresh, now)).toBe("settled");
    expect(hasNewerTurn(run, { ...stale, turnId: "other" })).toBe(false);
  });
});
