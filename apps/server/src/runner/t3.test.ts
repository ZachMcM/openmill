import { describe, expect, it, vi } from "vitest";
import { createT3Runner, effortOptionKey, parseThread, startArgs, type Exec } from "./t3.ts";

const input = {
  repoPath: "/src/app",
  message: "do the thing",
  title: "login",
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

function fakeExec(outputs: Record<string, unknown>) {
  return vi.fn<Exec>(async (_command, args) => {
    const key = args.slice(0, 2).join(" ");

    return JSON.stringify(outputs[key] ?? {});
  });
}

describe("startArgs", () => {
  it("never waits and reads the message from stdin", () => {
    expect(startArgs(input)).toEqual([
      "thread",
      "start",
      "/src/app",
      "-",
      "--title",
      "login",
      "--worktree",
      "origin/main",
      "--branch",
      "openmill/login",
      "--json",
    ]);
  });

  it("passes provider, model, and the provider's effort option together", () => {
    expect(startArgs({ ...input, provider: "codex", model: "gpt-6", effort: "high" })).toEqual(
      expect.arrayContaining([
        "--provider",
        "codex",
        "--model",
        "gpt-6",
        "--option",
        "reasoningEffort=high",
      ]),
    );
    expect(
      startArgs({ ...input, provider: "antigravity", model: "gemini", effort: "low" }),
    ).toContain("thought_level=low");
    expect(
      startArgs({ ...input, provider: "claudeAgent", model: "opus", effort: "max" }),
    ).toContain("effort=max");
  });

  it("drops options T3 can't take without both a provider and a model", () => {
    const modelOnly = startArgs({ ...input, model: "opus", effort: "high" });
    const providerOnly = startArgs({ ...input, provider: "codex", effort: "high" });

    expect(modelOnly).toContain("--model");
    expect(modelOnly).not.toContain("--option");
    expect(providerOnly).not.toContain("--provider");
    expect(providerOnly).not.toContain("--option");
    expect(startArgs(input)).not.toContain("--wait");
  });
});

describe("effortOptionKey", () => {
  it("maps each provider to its effort option id", () => {
    expect(effortOptionKey("codex")).toBe("reasoningEffort");
    expect(effortOptionKey("antigravity")).toBe("thought_level");
    expect(effortOptionKey("claudeAgent")).toBe("effort");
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

describe("createT3Runner", () => {
  it("starts a thread, pipes the message, and fills the worktree from show", async () => {
    const run = fakeExec({
      "thread start": { threadId: "t-1", link: "https://t3/t-1" },
      "thread show": { thread: { ...listed, activeRunId: "run:t-1:1", worktreePath: "/wt/login" } },
    });

    await expect(createT3Runner(run).start(input)).resolves.toEqual({
      threadId: "t-1",
      link: "https://t3/t-1",
      runId: "run:t-1:1",
      worktreePath: "/wt/login",
    });
    expect(run).toHaveBeenCalledWith("t3", startArgs(input), "/src/app", {
      input: "do the thing",
    });
    expect(run.mock.calls[1]?.[1]).toEqual(["thread", "show", "t-1", "--messages", "0", "--json"]);
  });

  it("fails a start that prints no thread id", async () => {
    await expect(createT3Runner(fakeExec({})).start(input)).rejects.toThrow("no thread id");
  });

  it("sends a message on stdin without waiting", async () => {
    const run = fakeExec({ "thread send": { runId: "run:t-1:2" } });

    await expect(createT3Runner(run).send("t-1", "again")).resolves.toEqual({
      runId: "run:t-1:2",
    });
    expect(run.mock.calls[0]?.[1]).toEqual(["thread", "send", "t-1", "-", "--json"]);
    expect(run.mock.calls[0]?.[3]).toEqual({ input: "again" });
  });

  it("lists a project's threads", async () => {
    const run = fakeExec({ "thread list": [listed, { nope: true }] });
    const threads = await createT3Runner(run).list("/src/app");

    expect(threads.map((thread) => thread.threadId)).toEqual(["t-1"]);
    expect(run.mock.calls[0]?.[1]).toEqual(["thread", "list", "--project", "/src/app", "--json"]);
  });

  it("reports whether t3 responds", async () => {
    const broken = vi.fn<Exec>().mockRejectedValue(new Error("ENOENT"));

    await expect(createT3Runner(fakeExec({})).ready()).resolves.toEqual({ ok: true });
    await expect(createT3Runner(broken).ready()).resolves.toMatchObject({ ok: false });
  });
});
