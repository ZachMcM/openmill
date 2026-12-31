import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_CONFIG } from "@openmill/core";
import {
  insertJob,
  insertRun,
  listJobs,
  listRuns,
  openDb,
  saveObservation,
  type Db,
} from "@openmill/db";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createEventBus } from "../sys/events.ts";
import { listJobsView, showJob } from "./actions.ts";
import { Mill } from "./index.ts";
import { makeMillDeps } from "./test-helpers.ts";

let dir: string;
let db: Db;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "openmill-history-"));
  db = openDb(join(dir, "openmill.db"));
});

afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

function addHistorical(id: string, state: string) {
  const prUrl = `https://github.com/org/repo/pull/${id}`;
  const { key } = insertJob(db, {
    id,
    repoPath: "/repo",
    targetKind: "prompt",
    targetRef: "Do the work",
    branchName: `openmill/${id}`,
    worktreePath: join(dir, id),
    runner: "t3",
    agent: "claudeAgent",
    model: "anthropic/opus",
    state,
    prUrl,
    prBaseBranch: "main",
    threadId: `t-${id}`,
    threadLink: `https://example.com/threads/${id}`,
  });

  insertRun(db, {
    jobKey: key,
    agent: "claudeAgent",
    threadId: `t-${id}`,
    runnerRunId: `r-${id}`,
    endedAt: new Date(),
    result: { status: "done" },
  });
  // Failing CI would start a follow-up on a job whose runner is available.
  saveObservation(db, {
    jobKey: key,
    prUrl,
    polledAt: new Date(),
    state: "OPEN",
    headSha: "abc",
    checks: {
      state: "FAILURE",
      checks: [{ name: "ci", status: "COMPLETED", conclusion: "FAILURE" }],
    },
    unresolvedThreads: [],
  });
}

it("starts up with T3 Code jobs in the database and leaves them and their runs as they were", async () => {
  addHistorical("1", "done");
  addHistorical("2", "merged");
  addHistorical("3", "failed");

  const read = () => listJobs(db).map((job) => ({ job, runs: listRuns(db, job.key) }));
  const before = read();
  const mill = new Mill({
    ...makeMillDeps({ db }),
    config: { get: () => DEFAULT_CONFIG },
    events: createEventBus(),
  });

  mill.reconcile();
  await mill.close();

  expect(read()).toEqual(before);
  expect((await listJobsView(db, { all: "true" })).jobs).toMatchObject([
    { id: "1", state: "done", runner: "t3", threadId: "t-1" },
    { id: "2", state: "merged", runner: "t3", threadId: "t-2" },
    { id: "3", state: "failed", runner: "t3", threadId: "t-3" },
  ]);
  expect(showJob(db, before[1]!.job)).toMatchObject({
    runner: "t3",
    agent: "claudeAgent",
    model: "anthropic/opus",
    threadLink: "https://example.com/threads/2",
    runs: [{ agent: "claudeAgent", result: { status: "done" } }],
  });
});
