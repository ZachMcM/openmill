import { describe, expect, it } from "vitest";
import { createT3Runner, parseThread, startArgs, validateT3Settings } from "./t3.ts";

const input = {
  repoPath: "/src/app",
  message: "do the thing",
  jobId: "login",
  prLabel: null,
  baseBranch: "origin/main",
  branchName: "openmill/login",
};

const listed = {
  threadId: "t-1",
  title: "login",
  link: "https://app.t3.codes/threads/p/t-1",
  status: "completed",
  latestRunId: "run:t-1:1",
  linkedPullRequest: null,
  pullRequests: [{ url: "https://github.com/o/r/pull/7", state: "open" }],
  pendingBackgroundTasks: [{ id: "bg" }],
};

describe("validateT3Settings", () => {
  const none = { runner: "t3" as const, agent: null, model: null, effort: null };

  it.each([
    {},
    { model: "opus" },
    { agent: "my-claude", model: "opus" },
    { agent: "claude", model: "opus", effort: "high" },
  ])("accepts %o", (settings) => {
    expect(validateT3Settings({ ...none, ...settings })).toBeUndefined();
  });

  it.each([
    [{ agent: "claude" }, /needs a model/],
    [{ agent: "claude", effort: "high" }, /needs a model/],
    [{ effort: "high" }, /needs an agent and a model/],
    [{ model: "opus", effort: "high" }, /needs an agent and a model/],
  ])("rejects %o", (settings, error) => {
    expect(validateT3Settings({ ...none, ...settings })).toMatch(error);
  });
});

describe("startArgs", () => {
  it("drops options T3 can't take without both an agent and a model", () => {
    const modelOnly = startArgs({ ...input, model: "opus", effort: "high" });
    const agentOnly = startArgs({ ...input, agent: "codex", effort: "high" });

    expect(modelOnly).toContain("--model");
    expect(modelOnly).not.toContain("--option");
    expect(agentOnly).not.toContain("--provider");
    expect(agentOnly).not.toContain("--option");
    expect(startArgs(input)).not.toContain("--wait");
  });

  it.each([
    ["claude", "claudeAgent", "effort"],
    ["codex", "codex", "reasoningEffort"],
    ["agy", "antigravity", "thought_level"],
    ["claudeAgent", "claudeAgent", "effort"],
    ["antigravity", "antigravity", "thought_level"],
    ["my-claude", "my-claude", "effort"],
  ])("passes the agent %s as the provider %s", (agent, provider, effortKey) => {
    const args = startArgs({ ...input, agent, model: "vendor/model", effort: "high" });

    expect(args.slice(args.indexOf("--provider"))).toEqual([
      "--provider",
      provider,
      "--model",
      "vendor/model",
      "--option",
      `${effortKey}=high`,
    ]);
  });
});

describe("parseThread", () => {
  it("normalizes a thread list entry", () => {
    expect(parseThread(listed)).toEqual({
      threadId: "t-1",
      title: "login",
      link: "https://app.t3.codes/threads/p/t-1",
      status: "completed",
      activeRunId: null,
      latestRunId: "run:t-1:1",
      pendingRequestCount: 0,
      pendingBackgroundTasks: 1,
      branch: null,
      worktreePath: null,
      linkedPullRequestUrl: "https://github.com/o/r/pull/7",
      error: null,
    });
  });

  it("ignores PRs linked only because they share a native GitHub stack", () => {
    const stacked = { url: "https://github.com/o/r/pull/48", state: "open", source: "stack" };
    const created = { url: "https://github.com/o/r/pull/49", state: "open", source: "created" };

    expect(parseThread({ ...listed, pullRequests: [stacked, created] })).toMatchObject({
      linkedPullRequestUrl: created.url,
    });
    expect(parseThread({ ...listed, pullRequests: [stacked] })).toMatchObject({
      linkedPullRequestUrl: null,
    });
  });

  it("prefers the linked PR and reads errors", () => {
    expect(
      parseThread(
        { ...listed, linkedPullRequest: { url: "https://github.com/o/r/pull/9" } },
        { message: "provider crashed" },
      ),
    ).toMatchObject({
      linkedPullRequestUrl: "https://github.com/o/r/pull/9",
      error: "provider crashed",
    });
    expect(parseThread({ title: "no id" })).toBeUndefined();
  });
});

describe("findSession", () => {
  const branches: Record<string, string> = {
    owned: "openmill/login",
    stale: "openmill/login",
    subagent: "openmill/login",
    other: "openmill/logout",
    orphan: "openmill/login",
  };
  const run = async (_command: string, [, action, threadId = ""]: string[]) =>
    JSON.stringify(
      action === "list"
        ? Object.keys(branches).map((id) => ({
            threadId: id,
            createdAt: id === "stale" ? "2026-01-01T00:00:00Z" : "2026-01-03T00:00:00Z",
            parentThreadId: id === "subagent" ? "orphan" : null,
          }))
        : { thread: { threadId, branch: branches[threadId], latestRunId: "run-1" } },
    );
  const search = {
    repoPath: "/src/app",
    worktreePath: "/worktrees/login",
    branchName: "openmill/login",
    jobId: "login",
    prLabel: null,
    callerSessionId: null,
    launchedAt: new Date("2026-01-02T00:00:00Z"),
    ownedThreadIds: new Set(["owned"]),
  };

  it("skips threads on the branch that this launch didn't create", async () => {
    const runner = createT3Runner("/worktrees", run);

    expect(await runner.findSession?.(search)).toMatchObject({
      threadId: "orphan",
      runId: "run-1",
    });
    expect(
      await runner.findSession?.({ ...search, ownedThreadIds: new Set(["owned", "orphan"]) }),
    ).toBeUndefined();
  });
});
