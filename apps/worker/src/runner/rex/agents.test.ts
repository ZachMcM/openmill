import type { AgentName, ExecutionSettings } from "@openmill/core";
import { describe, expect, it } from "vitest";
import { launchAgent, requireAgent, resumeAgent, validateRexSettings } from "./agents.ts";

const input = {
  prompt: 'fix `$HOME` and "quotes"\nthen stop',
  sessionId: "11111111-2222-4333-8444-555555555555",
  gitDir: "/src/my app/.git/worktrees/login",
  gitCommonDir: "/src/my app/.git",
};

describe("validateRexSettings", () => {
  const settings: ExecutionSettings = {
    runner: "rex",
    agent: "claude",
    model: null,
    effort: null,
  };

  it("needs a known agent and leaves model and effort optional", () => {
    expect(validateRexSettings(settings)).toBeUndefined();
    expect(validateRexSettings({ ...settings, model: "opus" })).toBeUndefined();
    expect(validateRexSettings({ ...settings, effort: "high" })).toBeUndefined();
    expect(validateRexSettings({ ...settings, agent: null })).toMatch(/pass --agent/);
    expect(validateRexSettings({ ...settings, agent: "claudeAgent" as AgentName })).toMatch(
      /"claudeAgent".*claude, codex/,
    );
  });

  it("needs a provider and model for opencode", () => {
    const opencode = { ...settings, agent: "opencode" as const };

    expect(validateRexSettings({ ...opencode, model: "openai/gpt-6" })).toBeUndefined();
    expect(validateRexSettings(opencode)).toMatch(/needs a model/);
    expect(validateRexSettings({ ...opencode, model: "gpt-6" })).toMatch(/can't use.*"gpt-6"/);
  });
});

describe("launchAgent", () => {
  it("starts claude in auto mode with a session ID it can resume", () => {
    expect(launchAgent("claude", { ...input, model: "opus", effort: "high" })).toEqual({
      command: [
        "claude",
        "--session-id",
        input.sessionId,
        "--permission-mode",
        "auto",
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

  it("skips antigravity's trust prompt only for a trusted path", () => {
    const trusted = launchAgent("agy", { ...input, trustedPath: "/work/login" }).command;

    expect(trusted).toContain('{"trustedWorkspaces":["/work/login"]}');
    expect(launchAgent("agy", input)).toEqual({
      command: ["agy", "--mode", "auto", "--prompt-interactive", input.prompt],
    });
  });

  it("gives opencode a session ID it accepts, and its model through the session", () => {
    const agentSessionId = "ses_11111111222243338444555555555555";

    expect(launchAgent("opencode", { ...input, model: "openai/gpt-6", effort: "low" })).toEqual({
      command: ["opencode", "--auto", "--session", agentSessionId, "--prompt", input.prompt],
      agentSessionId,
    });
  });

  it("leaves out model and effort when they aren't set", () => {
    expect(launchAgent("claude", input).command).toHaveLength(6);
    expect(launchAgent("codex", input).command.join(" ")).not.toMatch(/--model|reasoning_effort/);
  });
});

describe("resumeAgent", () => {
  const { prompt: message, ...session } = input;
  const settings = { model: "a-model", effort: "high" };

  it("continues the claude session with the launch settings", () => {
    expect(resumeAgent("claude", { ...session, ...settings, message })).toEqual([
      "claude",
      "--resume",
      input.sessionId,
      "--permission-mode",
      "auto",
      "--model",
      "a-model",
      "--effort",
      "high",
      message,
    ]);
  });

  it("continues the codex session with the launch settings", () => {
    const launched = launchAgent("codex", { ...input, ...settings }).command;

    expect(resumeAgent("codex", { ...session, ...settings, message })).toEqual([
      "codex",
      "resume",
      ...launched.slice(1, -1),
      input.sessionId,
      message,
    ]);
  });

  it("passes no message when the tab is only reopened", () => {
    expect(resumeAgent("claude", session)).toEqual([
      "claude",
      "--resume",
      input.sessionId,
      "--permission-mode",
      "auto",
    ]);
    expect(resumeAgent("codex", session).at(-1)).toBe(input.sessionId);
  });
});

describe("requireAgent", () => {
  it("names the supported agents", () => {
    expect(() => requireAgent("gemini")).toThrow(/"gemini".*claude, codex/);
    expect(() => requireAgent(null)).toThrow(/claude, codex/);
  });
});
