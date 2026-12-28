import { describe, expect, it } from "vitest";
import { jobsToStart, prioritize, waitingUpdates, type SchedulableJob } from "./scheduling.ts";
import type { JobState } from "./states.ts";

const WITH_PR: readonly JobState[] = ["done", "merged", "closed"];

function jobs(
  states: Record<string, JobState>,
  withPr: readonly string[] = [],
): Map<string, SchedulableJob> {
  return new Map(
    Object.entries(states).map(([id, state]) => [
      id,
      {
        id,
        state,
        blockedReason: null,
        prUrl:
          WITH_PR.includes(state) || withPr.includes(id)
            ? `https://github.com/o/r/pull/${id}`
            : null,
      },
    ]),
  );
}

const independent = new Map<string, string[]>();
const queued = (ids: readonly string[], withPr: readonly string[] = []) =>
  jobs(Object.fromEntries(ids.map((id) => [id, "queued" as const])), withPr);

const startAcrossRepos = (firstSlots: number, secondSlots: number, slots: number) => {
  const first = queued(["n1", "n2"]);
  const second = queued(["n3", "p1", "p2", "p3"], ["p1", "p2", "p3"]);
  const candidates = [
    ...jobsToStart(independent, first, firstSlots).map((id) => first.get(id)!),
    ...jobsToStart(independent, second, secondSlots).map((id) => second.get(id)!),
  ];

  return prioritize(candidates, slots).map((job) => job.id);
};

describe("scheduling", () => {
  const chain = new Map([
    ["a", []],
    ["b", ["a"]],
    ["c", ["b"]],
    ["d", []],
  ]);

  it("starts queued jobs with satisfied dependencies up to the free slots", () => {
    expect(
      jobsToStart(chain, jobs({ a: "queued", b: "queued", c: "queued", d: "queued" }), 5),
    ).toEqual(["a", "d"]);
    expect(
      jobsToStart(chain, jobs({ a: "done", b: "queued", c: "queued", d: "queued" }), 1),
    ).toEqual(["b"]);
    expect(
      jobsToStart(chain, jobs({ a: "running", b: "queued", c: "queued", d: "queued" }), 1),
    ).toEqual(["d"]);
    expect(
      jobsToStart(chain, jobs({ a: "queued", b: "queued", c: "queued", d: "queued" }), 0),
    ).toEqual([]);
  });

  it("blocks dependents of a failed job through the whole chain", () => {
    const updates = waitingUpdates(
      chain,
      jobs({ a: "failed", b: "queued", c: "queued", d: "queued" }),
    );

    expect(updates).toEqual(
      new Map([
        ["b", { state: "blocked", blockedReason: "dependency a is failed" }],
        ["c", { state: "blocked", blockedReason: "dependency b is blocked" }],
      ]),
    );
  });

  it("returns blocked jobs to queued once the dependency is requeued", () => {
    const blocked = new Map(jobs({ a: "queued", b: "blocked", c: "blocked", d: "done" }));

    expect(waitingUpdates(chain, blocked)).toEqual(
      new Map([
        ["b", { state: "queued", blockedReason: null }],
        ["c", { state: "queued", blockedReason: null }],
      ]),
    );
  });

  it("leaves jobs waiting on a running dependency queued", () => {
    expect(
      waitingUpdates(chain, jobs({ a: "running", b: "queued", c: "queued", d: "queued" })).size,
    ).toBe(0);
  });

  it("treats a dependency with a verified PR as satisfied even while it runs again", () => {
    expect(jobsToStart(chain, jobs({ a: "running", b: "queued" }, ["a"]), 1)).toEqual(["b"]);
    expect(jobsToStart(chain, jobs({ a: "needs_input", b: "queued" }, ["a"]), 1)).toEqual(["b"]);
    expect(jobsToStart(chain, jobs({ a: "merged", b: "queued" }), 1)).toEqual(["b"]);
    expect(waitingUpdates(chain, jobs({ a: "failed", b: "queued" }, ["a"])).size).toBe(0);
  });

  it("blocks dependents of a closed PR and requeues them when it reopens", () => {
    const closed = jobs({ a: "closed", b: "queued", c: "queued" });

    expect(jobsToStart(chain, closed, 5)).toEqual([]);
    expect(waitingUpdates(chain, closed)).toEqual(
      new Map([
        ["b", { state: "blocked", blockedReason: "dependency a is closed" }],
        ["c", { state: "blocked", blockedReason: "dependency b is blocked" }],
      ]),
    );
    expect(waitingUpdates(chain, jobs({ a: "done", b: "blocked", c: "blocked" }))).toEqual(
      new Map([
        ["b", { state: "queued", blockedReason: null }],
        ["c", { state: "queued", blockedReason: null }],
      ]),
    );
  });

  it("doesn't hold a queued follow-up on a job with a PR behind its dependencies", () => {
    const states = jobs({ a: "cancelled", b: "queued" }, ["b"]);

    expect(waitingUpdates(chain, states).size).toBe(0);
    expect(jobsToStart(chain, states, 1)).toEqual(["b"]);
  });

  describe("priority", () => {
    it("gives a single slot to PR work queued after a new feature", () => {
      expect(jobsToStart(independent, queued(["new", "pr"], ["pr"]), 1)).toEqual(["pr"]);
    });

    it("reserves one of several slots for new work and keeps each tier in order", () => {
      const states = queued(["n1", "p1", "n2", "p2", "p3"], ["p1", "p2", "p3"]);

      expect(jobsToStart(independent, states, 2)).toEqual(["p1", "n1"]);
      expect(jobsToStart(independent, states, 3)).toEqual(["p1", "p2", "n1"]);
      expect(jobsToStart(independent, states, 4)).toEqual(["p1", "p2", "p3", "n1"]);
      expect(jobsToStart(independent, states, 5)).toEqual(["p1", "p2", "p3", "n1", "n2"]);
    });

    it("fills every slot when only one kind of work can start", () => {
      expect(jobsToStart(independent, queued(["p1", "p2", "p3"], ["p1", "p2", "p3"]), 2)).toEqual([
        "p1",
        "p2",
      ]);
      expect(jobsToStart(independent, queued(["n1", "n2", "n3"]), 2)).toEqual(["n1", "n2"]);
    });

    it("doesn't reserve a slot for new work still waiting on a dependency", () => {
      const states = jobs({ a: "running", b: "queued", p1: "queued", p2: "queued" }, ["p1", "p2"]);

      expect(jobsToStart(chain, states, 2)).toEqual(["p1", "p2"]);
    });

    it("starts nothing when more jobs are running than the limit allows", () => {
      expect(jobsToStart(independent, queued(["n1", "p1", "p2"], ["p1", "p2"]), -1)).toEqual([]);
    });

    it("prefers PR work across repos within the repo and global limits", () => {
      expect(startAcrossRepos(2, 2, 1)).toEqual(["p1"]);
      expect(startAcrossRepos(2, 3, 3)).toEqual(["p1", "p2", "n1"]);
      expect(startAcrossRepos(2, 1, 4)).toEqual(["p1", "n1", "n2"]);
      expect(startAcrossRepos(0, 2, 4)).toEqual(["p1", "n3"]);
    });
  });
});
