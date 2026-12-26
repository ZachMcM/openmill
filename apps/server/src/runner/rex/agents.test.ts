import { describe, expect, it } from "vitest";
import { launchAgent, requireAgent } from "./agents.ts";

const input = {
  prompt: 'fix `$HOME` and "quotes"\nthen stop',
  sessionId: "11111111-2222-4333-8444-555555555555",
  gitDir: "/src/my app/.git/worktrees/login",
  gitCommonDir: "/src/my app/.git",
};

describe("launchAgent", () => {
  it("starts claude in auto mode with a session ID it can resume", () => {
    expect(launchAgent("claude", { ...input, model: "opus", effort: "high" })).toEqual({
      command: [
        "claude",
        "--permission-mode",
        "auto",
        "--session-id",
        input.sessionId,
        "--model",
        "opus",
        "--effort",
        "high",
        input.prompt,
      ],
      agentSessionId: input.sessionId,
    });
  });

  it("lets codex write the worktree's git data but not the repo's hooks", () => {
    const { command, agentSessionId } = launchAgent("codex", {
      ...input,
      model: "gpt-6",
      effort: "low",
    });

    expect(command).toContain(
      'permissions.openmill.filesystem={"/src/my app/.git"="write","/src/my app/.git/worktrees/login"="write","/src/my app/.git/hooks"="read"}',
    );
    expect(command).toContain('approvals_reviewer="auto_review"');
    expect(command.slice(-5)).toEqual([
      "--model",
      "gpt-6",
      "-c",
      'model_reasoning_effort="low"',
      input.prompt,
    ]);
    expect(agentSessionId).toBeUndefined();
  });

  it("leaves out model and effort when they aren't set", () => {
    expect(launchAgent("claude", input).command).toHaveLength(6);
    expect(launchAgent("codex", input).command.join(" ")).not.toMatch(/--model|reasoning_effort/);
  });
});

describe("requireAgent", () => {
  it("names the supported agents", () => {
    expect(() => requireAgent("gemini")).toThrow(/"gemini".*claude, codex/);
    expect(() => requireAgent(null)).toThrow(/claude, codex/);
  });
});
