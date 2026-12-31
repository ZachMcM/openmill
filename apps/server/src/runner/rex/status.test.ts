import { describe, expect, it } from "vitest";
import { ownsStatus, parseOccupant, parseSession } from "./status.ts";

const claudeProcess = {
  last_exit: null,
  child: { pid: 50952, name: "claude", argv0: "claude" },
  foreground: { pid: 50952, name: "claude", argv0: "claude" },
};
const codexProcess = {
  last_exit: null,
  child: { pid: 51020, name: "codex", argv0: "codex" },
  foreground: { pid: 51020, name: "codex", argv0: "codex" },
};
const piProcess = { last_exit: null, foreground: { pid: 20821, name: "node", argv0: "pi" } };
const grokProcess = {
  last_exit: null,
  foreground: { pid: 38477, name: "agent-host-2.0.25-macos-aarch64", argv0: "grok" },
};
const restoredShell = {
  last_exit: null,
  child: { pid: 55279, name: "login" },
  foreground: { pid: 55288, name: "zsh", argv0: "-zsh", invoked_path: "/bin/zsh" },
};
const restoringShim = {
  last_exit: null,
  child: { pid: 55282, name: "rex" },
  foreground: { pid: 55282, name: "rex" },
};
const quickFailure = { last_exit: { exit_code: 2, error: "exit status 2" }, home: "/Users/me" };

const missingCommand = { last_exit: { exit_code: 127, error: "exit status 127" } };

const claude = {
  app: "claude-code",
  effective_app: "claude-code",
  owner: { pid: 50952, name: "claude" },
};
const codex = { app: "codex", effective_app: "codex", owner: { pid: 51020, name: "codex" } };

const claudeDone = {
  records: [{ ...claude, state: "done", updated_at: "2026-12-26T15:43:58.967096-04:00" }],
};
const claudeTrust = {
  records: [
    {
      ...claude,
      state: "blocked",
      kind: "permission",
      msg: "trust this folder",
      updated_at: "2026-12-26T15:43:25.163492-04:00",
    },
  ],
};
const codexTrust = {
  records: [
    {
      ...codex,
      id: "startup/trust",
      state: "blocked",
      kind: "permission",
      updated_at: "2026-12-26T15:43:32.169081-04:00",
    },
  ],
};
const backgroundTask = {
  ...claude,
  id: "b7xtz2hx7",
  state: "working",
  title: "Sleep for 12 seconds in the background",
  updated_at: "2026-12-26T15:46:06.2406-04:00",
};

describe("parseOccupant", () => {
  it("tells an agent from a restored shell and a program that exited", () => {
    expect(parseOccupant(claudeProcess)).toEqual({ kind: "agent", agent: "claude", pid: 50952 });
    expect(parseOccupant(codexProcess)).toEqual({ kind: "agent", agent: "codex", pid: 51020 });
    expect(parseOccupant(piProcess)).toEqual({ kind: "agent", agent: "pi", pid: 20821 });
    expect(parseOccupant(grokProcess)).toEqual({ kind: "agent", agent: "grok", pid: 38477 });
    expect(parseOccupant(restoredShell)).toEqual({ kind: "shell" });
    expect(parseOccupant(quickFailure)).toEqual({ kind: "exited", notFound: false });
    expect(parseOccupant(missingCommand)).toEqual({ kind: "exited", notFound: true });
    expect(parseOccupant(restoringShim)).toEqual({ kind: "other", name: "rex" });
  });
});

describe("ownsStatus", () => {
  it("requires a record from the process itself", () => {
    expect(ownsStatus(claudeDone, 50952)).toBe(true);
    expect(ownsStatus(claudeDone, 51020)).toBe(false);
    expect(ownsStatus({ records: [] }, 50952)).toBe(false);
  });
});

describe("parseSession", () => {
  it("reads a finished turn and when it finished", () => {
    expect(parseSession("block:1", claudeDone, 50952)).toMatchObject({
      threadId: "block:1",
      status: "done",
      statusUpdatedAt: new Date("2026-12-26T19:43:58.967Z"),
      pendingRequestCount: 0,
      pendingBackgroundTasks: 0,
      error: null,
    });
  });

  it("reports one pending request, including when only a child record is blocked", () => {
    expect(parseSession("block:1", claudeTrust, 50952)).toMatchObject({
      pendingRequestCount: 1,
      pendingRequestReason: "trust this folder",
    });

    const trust = parseSession("block:1", codexTrust, 51020);

    expect(trust.pendingRequestCount).toBe(1);
    expect(trust).not.toHaveProperty("pendingRequestReason");
  });

  it("ignores the sign-in antigravity asks for while it loads the saved one", () => {
    const signIn = {
      records: [
        {
          state: "blocked",
          kind: "auth",
          app: "antigravity",
          msg: "Sign in required",
          updated_at: "2026-12-26T20:32:33.000Z",
          owner: { pid: 36136, name: "agy" },
        },
      ],
    };
    const shownAt = Date.parse("2026-12-26T20:32:33.000Z");

    expect(parseSession("block:1", signIn, 36136, shownAt + 1_000)).toMatchObject({
      status: "running",
      pendingRequestCount: 0,
    });
    expect(parseSession("block:1", signIn, 36136, shownAt + 5_000)).toMatchObject({
      pendingRequestCount: 1,
      pendingRequestReason: "Sign in required",
    });
  });

  it("keeps a turn open while a child works, and never ends it on a child's done", () => {
    const [done] = claudeDone.records;

    expect(parseSession("block:1", { records: [done, backgroundTask] }, 50952)).toMatchObject({
      status: "done",
      pendingBackgroundTasks: 1,
    });
    expect(
      parseSession("block:1", { records: [{ ...backgroundTask, state: "done" }] }, 50952),
    ).toMatchObject({ status: "idle", statusUpdatedAt: null, pendingBackgroundTasks: 0 });
  });

  it("reads errors, and has no status time before the agent reports", () => {
    const [done] = claudeDone.records;
    const failed = { records: [{ ...done, state: "error", msg: "API error" }] };

    expect(parseSession("block:1", failed, 50952)).toMatchObject({
      status: "error",
      error: "API error",
    });
    expect(parseSession("block:1", { records: [] }, 50952)).toMatchObject({
      status: "idle",
      statusUpdatedAt: null,
    });
    expect(() =>
      parseSession("block:1", { records: [{ ...done, state: "paused" }] }, 50952),
    ).toThrow(/unknown agent status "paused"/);
  });
});
