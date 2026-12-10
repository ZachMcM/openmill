import { describe, expect, it } from "vitest";
import { selectPrunable } from "./prune.ts";

const day = (n: number) => new Date(Date.UTC(2026, 10, n));

const jobs = [
  { key: 1, state: "merged", repoPath: "/r1", updatedAt: day(1) },
  { key: 2, state: "cancelled", repoPath: "/r1", updatedAt: day(10) },
  { key: 3, state: "running", repoPath: "/r1", updatedAt: day(10) },
  { key: 4, state: "closed", repoPath: "/r2", updatedAt: day(5) },
  { key: 5, state: "merged", repoPath: "/r2", updatedAt: day(5) },
  { key: 6, state: "failed", repoPath: "/r2", updatedAt: day(1) },
];

const keys = (list: Array<{ key: number }>) => list.map((job) => job.key);

describe("selectPrunable", () => {
  it("prunes every finished job by default and never unfinished ones", () => {
    const { prune, held } = selectPrunable(jobs, [], {});

    expect(keys(prune)).toEqual([1, 2, 4, 5]);
    expect(held).toEqual([]);
  });

  it("holds a finished job back while an unfinished job depends on it", () => {
    const { prune, held } = selectPrunable(
      jobs,
      [
        [3, 1],
        [6, 1],
        [5, 4],
      ],
      {},
    );

    expect(keys(prune)).toEqual([2, 4, 5]);
    expect(held).toEqual([{ job: jobs[0], dependents: [jobs[2], jobs[5]] }]);
  });

  it("filters by state, age, and repo", () => {
    expect(keys(selectPrunable(jobs, [], { states: ["merged"] }).prune)).toEqual([1, 5]);
    expect(keys(selectPrunable(jobs, [], { before: day(5) }).prune)).toEqual([1]);
    expect(keys(selectPrunable(jobs, [], { repo: "/r2" }).prune)).toEqual([4, 5]);
  });

  it("ignores unfinished states even when asked for them", () => {
    expect(keys(selectPrunable(jobs, [], { states: ["running", "failed"] }).prune)).toEqual([]);
  });
});
