import { DEFAULT_CONFIG, type SessionAttachTarget } from "@openmill/core";
import { insertJob, openDb, updateJob, type Db } from "@openmill/server/testing";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createApp } from "../http/app.ts";
import type { Runner } from "../runner/types.ts";
import { Mill } from "./index.ts";
import { TEST_WORKER_ID, makeMillDeps, makeRunner } from "./test-helpers.ts";

let db: Db;

beforeEach(() => {
  db = openDb(":memory:");
});

afterEach(() => {
  db.close();
});

function addJob(overrides: Partial<Parameters<typeof insertJob>[1]> = {}) {
  return insertJob(db, {
    id: "job-1",
    repoId: "/repo",
    repoPath: "/repo",
    state: "needs_input",
    targetKind: "file",
    targetRef: "job-1.md",
    branchName: "openmill/job-1",
    worktreePath: "/worktrees/job-1",
    runner: "rex",
    workerId: TEST_WORKER_ID,
    threadId: "thread-1",
    ...overrides,
  });
}

async function attach(runner: Partial<Runner> = {}, query = "") {
  const mill = new Mill({
    ...makeMillDeps({ db, runners: { rex: makeRunner(runner) } }),
    config: { get: () => DEFAULT_CONFIG },
  });
  const app = createApp(mill, {
    version: "0.0.0-test",
    shutdown: new AbortController().signal,
    onShutdown: () => {},
  });
  const response = await app.request(`/jobs/job-1/attach?repoId=/repo${query}`);

  await mill.close();

  return { status: response.status, body: await response.json() };
}

it.each<SessionAttachTarget>([
  {
    kind: "command",
    command: ["opencode", "--session", "thread-1"],
    cwd: "/worktrees/job-1",
    display: "opencode --session thread-1",
  },
  { kind: "url", url: "https://example.com/thread-1" },
  { kind: "label", label: "openmill / app/job-1" },
])("returns the runner's $kind target", async (target) => {
  addJob({ sessionLabel: "saved label", threadLink: "https://example.com/saved" });

  expect(await attach({ attachTarget: async () => target })).toEqual({
    status: 200,
    body: { id: "job-1", runner: "rex", target },
  });
});

it("falls back to the saved link, then the saved label", async () => {
  const job = addJob({
    sessionLabel: "openmill / app/job-1",
    threadLink: "https://example.com/saved",
  });

  expect((await attach({ attachTarget: async () => null })).body).toMatchObject({
    target: { kind: "url", url: "https://example.com/saved" },
  });

  updateJob(db, job.key, { threadLink: null });
  expect((await attach()).body).toMatchObject({
    target: { kind: "label", label: "openmill / app/job-1" },
  });

  updateJob(db, job.key, { sessionLabel: null });
  expect((await attach()).status).toBe(409);
});

it("focuses only when asked, and still returns the label when that fails", async () => {
  addJob({ sessionLabel: "openmill / app/job-1" });

  const focused: string[] = [];
  const focus = async (threadId: string) => {
    focused.push(threadId);

    return true;
  };

  expect((await attach({ focus })).body).not.toHaveProperty("focused");
  expect(focused).toEqual([]);

  expect((await attach({ focus }, "&focus=true")).body).toMatchObject({ focused: true });
  expect(focused).toEqual(["thread-1"]);

  const failed = await attach(
    {
      focus: async () => {
        throw new Error("Rex isn't running");
      },
    },
    "&focus=true",
  );

  expect(failed).toEqual({
    status: 200,
    body: {
      id: "job-1",
      runner: "rex",
      target: { kind: "label", label: "openmill / app/job-1" },
    },
  });
});

it.each([
  ["it hasn't started", { state: "queued", threadId: null }, "job-1 is queued and has no session"],
  [
    "another worker owns it",
    { workerId: "other", workerName: "desktop" },
    "job-1 belongs to worker desktop",
  ],
  ["its runner is unavailable", { runner: "t3" as const }, "the T3 Code runner isn't available"],
])("rejects a job when %s", async (_, overrides, message) => {
  addJob({ sessionLabel: "openmill / app/job-1", ...overrides });

  expect(await attach()).toEqual({
    status: 409,
    body: { error: expect.stringContaining(message) },
  });
});
