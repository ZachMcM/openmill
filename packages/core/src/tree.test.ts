import { describe, expect, it } from "vitest";
import type { JobSummary } from "./api.ts";
import { jobTree, treeParent, type TreeRow } from "./tree.ts";

function job(id: string, parentId: string | null = null, repo = "/repos/app"): JobSummary {
  return {
    id,
    repo,
    repoId: repo,
    state: "queued",
    reason: null,
    runner: "rex",
    workerId: null,
    workerName: null,
    pendingAction: null,
    threadId: null,
    sessionLabel: null,
    threadLink: null,
    prUrl: null,
    prTitle: null,
    dependsOn: parentId === null ? [] : [parentId],
    parentId,
    updatedAt: 0,
  };
}

function draw(rows: TreeRow[]): string[] {
  return rows.map((row) => {
    if (row.kind === "repo") {
      return `[${row.label}]`;
    }

    return `${row.prefix}${row.job.id}${row.hiddenParent ? ` ← ${row.hiddenParent}` : ""}`;
  });
}

function labels(repos: string[]): string[] {
  return jobTree(repos.map((repo) => job("a", null, repo))).flatMap((row) =>
    row.kind === "repo" ? [row.label] : [],
  );
}

describe("jobTree", () => {
  it("draws nothing for an empty list and no connectors for independent jobs", () => {
    expect(jobTree([])).toEqual([]);
    expect(draw(jobTree([job("b"), job("a")]))).toEqual(["b", "a"]);
  });

  it("indents a linear stack", () => {
    expect(draw(jobTree([job("a"), job("b", "a"), job("c", "b")]))).toEqual([
      "a",
      "└─ b",
      "   └─ c",
    ]);
  });

  it("draws branches depth-first, keeping list order among siblings", () => {
    const jobs = [
      job("runner-contract"),
      job("fix-typo"),
      job("runner-lifecycle", "runner-contract"),
      job("rex-runner", "runner-lifecycle"),
      job("rex-events", "rex-runner"),
      job("runner-cli", "rex-runner"),
      job("rex-resume", "rex-events"),
      job("docs", "runner-contract"),
    ];

    expect(draw(jobTree(jobs))).toEqual([
      "runner-contract",
      "├─ runner-lifecycle",
      "│  └─ rex-runner",
      "│     ├─ rex-events",
      "│     │  └─ rex-resume",
      "│     └─ runner-cli",
      "└─ docs",
      "fix-typo",
    ]);
  });

  it("nests a child that was created before its parent", () => {
    expect(draw(jobTree([job("child", "parent"), job("parent")]))).toEqual(["parent", "└─ child"]);
  });

  it("groups interleaved repos and keeps the same ID in two repos apart", () => {
    const jobs = [
      job("eng-1", null, "/repos/web"),
      job("eng-1", null, "/repos/api"),
      job("eng-2", "eng-1", "/repos/web"),
      job("eng-3", "eng-1", "/repos/api"),
    ];

    expect(draw(jobTree(jobs))).toEqual([
      "[web]",
      "eng-1",
      "└─ eng-2",
      "[api]",
      "eng-1",
      "└─ eng-3",
    ]);
  });

  it("adds parent directories to a repo label until it is unique", () => {
    expect(labels(["/src/work/app", "/src/home/app", "/src/api"])).toEqual([
      "work/app",
      "home/app",
      "api",
    ]);
    expect(labels(["/src/a/x/app", "/src/b/x/app"])).toEqual(["a/x/app", "b/x/app"]);
    expect(labels(["/app", "/src/app", "/src/my-app"])).toEqual(["/app", "/src/app", "my-app"]);
  });

  it("makes a job with an unlisted parent a root that names the parent", () => {
    expect(draw(jobTree([job("c", "b"), job("d", "c")]))).toEqual(["c ← b", "└─ d"]);
  });
});

describe("treeParent", () => {
  const chain = new Map([
    ["a", []],
    ["b", ["a"]],
    ["c", ["a", "b"]],
  ]);

  it("picks the deepest dependency", () => {
    expect(treeParent(chain, "a", new Set())).toBeNull();
    expect(treeParent(chain, "c", new Set())).toBe("b");
  });

  it("moves up past hidden finished jobs", () => {
    expect(treeParent(chain, "c", new Set(["b"]))).toBe("a");
    expect(treeParent(chain, "c", new Set(["a", "b"]))).toBeNull();
    expect(treeParent(chain, "c", new Set(["a"]))).toBe("b");
  });
});
