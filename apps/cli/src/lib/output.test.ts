import { stripVTControlCharacters } from "node:util";
import type { RunSummary } from "@openmill/core";
import { expect, it } from "vitest";
import { formatRuns, hyperlink, table, truncate } from "./output.ts";

it("aligns columns when a cell is a hyperlink", () => {
  const link = hyperlink("#41", "https://github.com/some-org/app.js/pull/41");
  const lines = table(
    ["PR", "UPDATED"],
    [
      [link, "12m"],
      ["", "2m"],
      ["#1234", "9m"],
    ],
  );

  expect(link).toBe("\x1b]8;;https://github.com/some-org/app.js/pull/41\x07#41\x1b]8;;\x07");
  expect(stripVTControlCharacters(lines).split("\n")).toEqual([
    "PR     UPDATED",
    "#41    12m",
    "       2m",
    "#1234  9m",
  ]);
});

it("truncates by terminal columns without splitting a character", () => {
  expect(truncate("fix login", 9)).toBe("fix login");
  expect(truncate("fix login", 5)).toBe("fix…");
  expect(truncate("修正ログイン", 6)).toBe("修正…");
  expect(truncate("ok 👩‍💻👩‍💻", 6)).toBe("ok 👩‍💻…");
});

const MINUTE = 60_000;

function makeRun(id: number, fields: Partial<RunSummary> = {}): RunSummary {
  return {
    id,
    kind: "feature",
    provider: null,
    model: null,
    effort: null,
    gate: null,
    trigger: null,
    startedAt: 0,
    deliveredAt: null,
    endedAt: null,
    result: null,
    ...fields,
  };
}

function runLines(runs: RunSummary[], jobState: string): string[] {
  return stripVTControlCharacters(formatRuns(runs, jobState)).split("\n");
}

it("lists each run with its trigger and reason", () => {
  const runs = [
    makeRun(3, { endedAt: 65 * MINUTE, result: { status: "done" } }),
    makeRun(5, {
      kind: "followup",
      gate: "open",
      trigger: { reviewId: "r1", threads: ["t1", "t2"], checks: ["lint", "test"], headSha: "a" },
      endedAt: 4 * MINUTE,
      result: { status: "failed", reason: "the agent\n  exited" },
    }),
    makeRun(8, { kind: "restack", endedAt: 45_000, result: { status: "done" } }),
    makeRun(12, {
      kind: "followup",
      gate: "closed",
      trigger: { reviewId: null, threads: [], checks: ["lint"], headSha: "b" },
    }),
  ];

  expect(runLines(runs, "running")).toEqual([
    "RUN  KIND      TIME     GATE    RESULT",
    "3    feature   1h 5m    -       done",
    "5    followup  4m       open    failed",
    "  trigger: failing checks lint, test; review; 2 threads",
    "  reason: the agent exited",
    "8    restack   45s      -       done",
    "12   followup  running  closed  -",
    "  trigger: failing checks lint",
  ]);
});

it("doesn't show an open run as running once the job has moved on", () => {
  // Approving an awaiting_push job starts a new run and leaves the old one open.
  expect(runLines([makeRun(1), makeRun(2)], "awaiting_push").slice(1)).toEqual([
    "1    feature  -              -     -",
    "2    feature  awaiting_push  -     -",
  ]);
});

it("says when a job has no runs", () => {
  expect(runLines([], "queued")).toEqual(["no runs yet"]);
});
