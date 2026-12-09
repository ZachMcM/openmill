import { describe, expect, it } from "vitest";
import {
  CONFIG_JSON_SCHEMA,
  CONFIG_KEYS,
  DEFAULT_CONFIG,
  REPO_CONFIG_KEYS,
  parseConfigValue,
  resolveConfig,
  resolvePrompt,
  resolveRepoConfig,
} from "./config.ts";
import { DEFAULT_FEATURE_PROMPT, PROMPT_KINDS } from "./prompts.ts";

describe("config", () => {
  it("parses values by key", () => {
    expect(parseConfigValue("concurrency", "4")).toEqual({ ok: true, value: 4 });
    expect(parseConfigValue("concurrency", "0").ok).toBe(false);
    expect(parseConfigValue("concurrency", "1.5").ok).toBe(false);
    expect(parseConfigValue("effort", "xhigh")).toEqual({ ok: true, value: "xhigh" });
    expect(parseConfigValue("effort", " ").ok).toBe(false);
    expect(parseConfigValue("agent", "codex")).toEqual({ ok: true, value: "codex" });
    expect(parseConfigValue("permission_mode", "auto")).toEqual({ ok: true, value: "auto" });
    expect(parseConfigValue("permission_mode", "bypass")).toEqual({ ok: true, value: "bypass" });
    expect(parseConfigValue("permission_mode", "manual").ok).toBe(false);
    expect(parseConfigValue("terminal", "herdr")).toEqual({ ok: true, value: "herdr" });
    expect(parseConfigValue("terminal", "tmux")).toEqual({ ok: true, value: "tmux" });
    expect(parseConfigValue("terminal", "screen").ok).toBe(false);
    expect(parseConfigValue("model", "opus")).toEqual({ ok: true, value: "opus" });
    expect(parseConfigValue("notify_desktop", "false")).toEqual({ ok: true, value: false });
    expect(parseConfigValue("notify_desktop", "no").ok).toBe(false);
    expect(parseConfigValue("review_push", "auto")).toEqual({ ok: true, value: "auto" });
    expect(parseConfigValue("ci_push", "never").ok).toBe(false);
    expect(parseConfigValue("followup_attempts", "0").ok).toBe(false);
    expect(parseConfigValue("trusted_bots", "a[bot], b[bot],")).toEqual({
      ok: true,
      value: ["a[bot]", "b[bot]"],
    });
  });

  it("fills defaults and drops unknown or invalid stored values", () => {
    expect(resolveConfig(undefined)).toEqual(DEFAULT_CONFIG);
    expect(DEFAULT_CONFIG.permission_mode).toBe("auto");
    expect(
      resolveConfig({
        concurrency: 3,
        effort: "nope",
        extra: 1,
        model: "sonnet",
        trusted_bots: ["a[bot]", "b[bot]"],
      }),
    ).toEqual({
      ...DEFAULT_CONFIG,
      concurrency: 3,
      model: "sonnet",
      trusted_bots: ["a[bot]", "b[bot]"],
    });
  });

  it("resets an effort Claude doesn't support but leaves Codex efforts alone", () => {
    expect(resolveConfig({ effort: "ultra" }).effort).toBe(DEFAULT_CONFIG.effort);
    expect(resolveConfig({ agent: "codex", effort: "ultra" }).effort).toBe("ultra");
  });

  it("parses repos, prompts, and skills and drops invalid entries", () => {
    const config = resolveConfig({
      $schema: "./config.schema.json",
      setupComplete: true,
      skills: { method: "symlink", targets: ["claude", "vim"] },
      prompts: { feature: "Global feature.", followup: " ", other: "x" },
      repos: {
        "/work/app": {
          base: "develop",
          concurrency: 0,
          review_push: "auto",
          trusted_bots: ["ci[bot]"],
          prompts: { followup: "Repo followup." },
        },
        "/work/broken": "nope",
      },
    });

    expect(config.setupComplete).toBe(true);
    expect(config.skills).toEqual({ method: "symlink", targets: ["claude"] });
    expect(config.prompts).toEqual({ feature: "Global feature." });
    expect(config.repos).toEqual({
      "/work/app": {
        base: "develop",
        review_push: "auto",
        trusted_bots: ["ci[bot]"],
        prompts: { followup: "Repo followup." },
      },
    });
  });

  it("merges repo overrides over global defaults", () => {
    const config = resolveConfig({
      concurrency: 4,
      model: "opus",
      prompts: { feature: "Global feature.", followup: "Global followup." },
      repos: { "/work/app": { concurrency: 1, base: "develop", prompts: { followup: "Repo." } } },
    });

    expect(resolveRepoConfig(config, "/work/app")).toMatchObject({
      concurrency: 1,
      model: "opus",
      base: "develop",
      review_push: DEFAULT_CONFIG.review_push,
      prompts: { feature: "Global feature.", followup: "Repo." },
    });
    expect(resolveRepoConfig(config, "/work/other")).toMatchObject({ concurrency: 4 });
    expect(resolveRepoConfig(config, "/work/other")).not.toHaveProperty("base");
  });

  it("resolves a prompt from the repo, then global config, then the default", () => {
    const config = resolveConfig({
      prompts: { followup: "Global." },
      repos: { "/work/app": { prompts: { followup: "Repo." } } },
    });

    expect(resolvePrompt(config, "followup", "/work/app")).toEqual({
      text: "Repo.",
      source: "repo",
    });
    expect(resolvePrompt(config, "followup", "/work/other")).toEqual({
      text: "Global.",
      source: "global",
    });
    expect(resolvePrompt(config, "feature", "/work/app")).toEqual({
      text: DEFAULT_FEATURE_PROMPT,
      source: "default",
    });
  });

  it("documents every key in the JSON schema", () => {
    const { properties } = CONFIG_JSON_SCHEMA;
    const repoProperties = properties.repos.additionalProperties.properties;

    expect(CONFIG_JSON_SCHEMA.$schema).toBe("https://json-schema.org/draft/2020-12/schema");
    expect(Object.keys(properties)).toEqual(
      expect.arrayContaining([...CONFIG_KEYS, "setupComplete", "skills", "prompts", "repos"]),
    );
    expect(Object.keys(repoProperties)).toEqual(
      expect.arrayContaining([...REPO_CONFIG_KEYS, "prompts"]),
    );
    expect(Object.keys(properties.prompts.properties)).toEqual([...PROMPT_KINDS]);
  });
});
