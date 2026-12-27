import { DEFAULT_CONFIG } from "@openmill/core";
import { describe, expect, it } from "vitest";
import { resolveRunnerSettings } from "./runner-settings.ts";

describe("resolveRunnerSettings", () => {
  const none = { provider: null, model: null, effort: null };
  const config = { ...DEFAULT_CONFIG, agent: "claude" as const };

  it.each([
    [{}, true],
    [{ model: "gpt" }, true],
    [{ provider: "claudeAgent", model: "opus", effort: "high" }, true],
    [{ provider: "claudeAgent" }, false],
    [{ effort: "high" }, false],
    [{ model: "opus", effort: "high" }, false],
  ])("on T3 Code, accepts %o: %s", (overrides, ok) => {
    const settings = { runner: "t3" as const, ...none, ...overrides };

    expect(resolveRunnerSettings(config, settings)).toMatchObject(
      ok ? { ok, value: settings } : { ok },
    );
  });

  it.each([
    [{}, "claude"],
    [{ provider: "codex" }, "codex"],
    [{ model: "opus" }, "claude"],
    [{ effort: "high" }, "claude"],
  ])("on Rex, runs %o with %s", (overrides, provider) => {
    const settings = { runner: "rex" as const, ...none, ...overrides };

    expect(resolveRunnerSettings(config, settings)).toEqual({
      ok: true,
      value: { ...settings, provider },
    });
  });

  it("on Rex, names the supported agents when it rejects one", () => {
    expect(
      resolveRunnerSettings(config, { runner: "rex", ...none, provider: "claudeAgent" }),
    ).toEqual({ ok: false, error: expect.stringMatching(/"claudeAgent".*claude, codex/) });
  });
});
