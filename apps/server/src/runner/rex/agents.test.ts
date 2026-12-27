import { describe, expect, it } from "vitest";
import { agentSettingsError, launchAgent, requireAgent, resumeAgent } from "./agents.ts";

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

  it("gives opencode its model and effort through its config, and a session ID it accepts", () => {
    expect(launchAgent("opencode", { ...input, model: "openai/gpt-6", effort: "low" })).toEqual({
      command: [
        "env",
        'OPENCODE_CONFIG_CONTENT={"model":"openai/gpt-6#low"}',
        "opencode",
        "--standalone",
        "--auto",
        "--session",
        "ses_11111111222243338444555555555555",
        "--prompt",
        input.prompt,
      ],
      agentSessionId: "ses_11111111222243338444555555555555",
    });
    expect(launchAgent("opencode", input).command[0]).toBe("opencode");
  });

  it("skips antigravity's trust prompt only for a trusted path", () => {
    const trusted = launchAgent("agy", { ...input, trustedPath: "/work/login" }).command;

    expect(trusted).toContain('{"trustedWorkspaces":["/work/login"]}');
    expect(launchAgent("agy", input)).toEqual({
      command: ["agy", "--mode", "auto", "--prompt-interactive", input.prompt],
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

describe("agentSettingsError", () => {
  it("needs a model for opencode's effort", () => {
    expect(agentSettingsError("opencode", { effort: "high" })).toMatch(/--effort needs --model/);
    expect(agentSettingsError("opencode", { model: "openai/gpt-6", effort: "high" })).toBe(
      undefined,
    );
    expect(agentSettingsError("pi", { effort: "high" })).toBe(undefined);
  });
});

describe("requireAgent", () => {
  it("names the supported agents", () => {
    expect(() => requireAgent("gemini")).toThrow(/"gemini".*claude, codex/);
    expect(() => requireAgent(null)).toThrow(/claude, codex/);
  });
});
