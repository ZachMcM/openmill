import { stripVTControlCharacters } from "node:util";
import type { JobSummary } from "@openmill/core";
import { describe, expect, it } from "vitest";
import { formatJobs } from "./jobs.ts";

function makeJob(overrides: Partial<JobSummary> = {}): JobSummary {
  return {
    id: "eng-1",
    repo: "/repos/app",
    repoId: "github.com/org/app",
    state: "running",
    reason: null,
    runner: "rex",
    workerId: "w-1",
    workerName: "mac-studio",
    pendingAction: null,
    threadId: "t-1",
    sessionLabel: null,
    threadLink: null,
    prUrl: "https://github.com/org/app/pull/1",
    prTitle: "Add auth",
    dependsOn: [],
    parentId: null,
    updatedAt: Date.now(),
    ...overrides,
  };
}

describe("formatJobs", () => {
  it("keeps single-machine local tables without a WORKER column", () => {
    const out = stripVTControlCharacters(formatJobs({ jobs: [makeJob()], hidden: 0 }));
    const header = out.split("\n")[0] ?? "";

    expect(header).toMatch(/JOB\s+STATE\s+PR\s+UPDATED\s+REASON/);
    expect(header).not.toContain("WORKER");
  });

  it("shows a WORKER column between STATE and PR when jobs span multiple workers", () => {
    const out = stripVTControlCharacters(
      formatJobs({
        jobs: [
          makeJob({ id: "eng-1", workerId: "w-1", workerName: "mac-studio" }),
          makeJob({ id: "eng-2", workerId: "w-2", workerName: "linux-box" }),
        ],
        hidden: 0,
      }),
    );
    const header = out.split("\n")[0] ?? "";

    expect(header).toMatch(/JOB\s+STATE\s+WORKER\s+PR\s+UPDATED\s+REASON/);
    expect(out).toContain("mac-studio");
    expect(out).toContain("linux-box");
  });

  it("shows a WORKER column when showWorker is forced for a remote server", () => {
    const out = stripVTControlCharacters(
      formatJobs(
        { jobs: [makeJob({ workerId: "w-1", workerName: null })], hidden: 0 },
        { showWorker: true },
      ),
    );
    const header = out.split("\n")[0] ?? "";

    expect(header).toMatch(/JOB\s+STATE\s+WORKER\s+PR\s+UPDATED\s+REASON/);
    expect(out).toContain("w-1");
  });
});
