import { describe, expect, it } from "vitest";
import { CONFIG_JSON_SCHEMA } from "./config-schema.ts";
import {
  CONFIG_KEYS,
  DEFAULT_CONFIG,
  LOCAL_SERVER,
  REPO_CONFIG_KEYS,
  parseConfigValue,
  parseRepoConfigValue,
  resolveConfig,
  resolvePrompt,
  resolveRepoConfig,
  unknownConfigKey,
  validateServerName,
} from "./config.ts";
import { DEFAULT_FEATURE_PROMPT, PROMPT_KINDS } from "./prompts.ts";

describe("config", () => {
  it("parses values by key", () => {
    expect(parseConfigValue("concurrency", "4")).toEqual({ ok: true, value: 4 });
    expect(parseConfigValue("concurrency", "0").ok).toBe(false);
    expect(parseConfigValue("concurrency", "1.5").ok).toBe(false);
    expect(parseConfigValue("agent", "codex")).toEqual({ ok: true, value: "codex" });
    expect(parseConfigValue("agent", " claude ")).toEqual({ ok: true, value: "claude" });
    expect(parseConfigValue("agent", "claudeAgent").ok).toBe(false);
    expect(parseRepoConfigValue("runner", "t3").ok).toBe(false);
    expect(parseConfigValue("agent", " ").ok).toBe(false);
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
    expect(
      resolveConfig({
        concurrency: 3,
        provider: "codex",
        model: " ",
        effort: "",
        extra: 1,
        trusted_bots: ["a[bot]", "b[bot]"],
      }),
    ).toEqual({
      ...DEFAULT_CONFIG,
      concurrency: 3,
      trusted_bots: ["a[bot]", "b[bot]"],
    });
  });

  it("parses repos and prompts and drops invalid entries", () => {
    const config = resolveConfig({
      $schema: "./config.schema.json",
      setupComplete: true,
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

  it("reads runner, agent, model, and effort globally and per repo and drops invalid values", () => {
    const settings = { runner: "rex", agent: "codex", model: "gpt", effort: "high" };

    expect(resolveConfig({ ...settings, repos: { "/work/app": settings } })).toMatchObject({
      ...settings,
      repos: { "/work/app": settings },
    });

    const invalid = resolveConfig({
      runner: "tmux",
      agent: " ",
      repos: { "/work/app": { runner: "tmux", agent: " ", model: " " } },
    });

    expect(invalid.runner).toBe("rex");
    expect(invalid.agent).toBeUndefined();
    expect(invalid.repos).toEqual({ "/work/app": {} });
  });

  it("reads null as a cleared agent, model, or effort and drops it for other keys", () => {
    const config = resolveConfig({
      runner: "rex",
      agent: "claude",
      model: "opus",
      effort: null,
      concurrency: null,
      repos: { "/work/app": { model: null, runner: null, base: null } },
    });

    expect(config).toMatchObject({ effort: null, concurrency: DEFAULT_CONFIG.concurrency });
    expect(config.repos).toEqual({ "/work/app": { model: null } });
    expect(resolveRepoConfig(config, "/work/app")).toMatchObject({ agent: "claude", model: null });
    expect(parseConfigValue("concurrency", null).ok).toBe(false);
    expect(parseRepoConfigValue("runner", null).ok).toBe(false);
  });

  it("merges repo overrides over global defaults", () => {
    const config = resolveConfig({
      concurrency: 4,
      followup_attempts: 5,
      prompts: { feature: "Global feature.", followup: "Global followup." },
      repos: { "/work/app": { concurrency: 1, base: "develop", prompts: { followup: "Repo." } } },
    });

    expect(resolveRepoConfig(config, "/work/app")).toMatchObject({
      concurrency: 1,
      followup_attempts: 5,
      base: "develop",
      review_push: DEFAULT_CONFIG.review_push,
      prompts: { feature: "Global feature.", followup: "Repo." },
    });
    expect(resolveRepoConfig(config, "/work/other")).toMatchObject({ concurrency: 4 });
    expect(resolveRepoConfig(config, "/work/other")).not.toHaveProperty("base");
  });

  it("merges a repo's runner, agent, model, and effort over the global ones", () => {
    const global = { runner: "rex", agent: "claude", model: "opus", effort: "high" };
    const config = resolveConfig({
      ...global,
      repos: { "/work/app": { agent: "codex", model: "gpt" } },
    });

    expect(resolveRepoConfig(config, "/work/app")).toMatchObject({
      runner: "rex",
      agent: "codex",
      model: "gpt",
      effort: null,
    });
    expect(resolveRepoConfig(config, "/work/other")).toMatchObject(global);
  });

  it.each([
    ["an explicit T3 Code runner", { runner: "t3" }],
    ["no runner, which used to mean T3 Code", {}],
  ])("drops execution settings saved with %s and keeps the rest", (_name, runner) => {
    const rex = { runner: "rex", agent: "codex", model: "gpt", effort: "high" };
    const config = resolveConfig({
      ...runner,
      agent: "claude",
      model: "anthropic/opus",
      effort: "max",
      concurrency: 5,
      repos: {
        "/work/inherits": { agent: "claude", model: "opus", base: "dev" },
        "/work/t3": { runner: "t3", effort: "low", ci_push: "wait" },
        "/work/rex": rex,
      },
    });

    expect(config).toEqual({
      ...DEFAULT_CONFIG,
      concurrency: 5,
      repos: {
        "/work/inherits": { base: "dev" },
        "/work/t3": { ci_push: "wait" },
        "/work/rex": rex,
      },
    });
    expect(resolveRepoConfig(config, "/work/inherits")).toMatchObject({ agent: null, model: null });
  });

  it("lets a former T3 Code repo inherit the global Rex settings", () => {
    const rex = { runner: "rex", agent: "claude", model: "opus", effort: "high" };
    const config = resolveConfig({
      ...rex,
      repos: {
        "/work/t3": { runner: "t3", agent: "codex", model: "gpt", effort: "low", base: "dev" },
        "/work/provider": { agent: "claude-work", model: "sonnet" },
        "/work/rex-provider": { runner: "rex", agent: "claudeAgent", effort: "low" },
        "/work/model": { model: "haiku" },
      },
    });

    expect(resolveRepoConfig(config, "/work/t3")).toMatchObject({ ...rex, base: "dev" });
    expect(resolveRepoConfig(config, "/work/provider")).toMatchObject(rex);
    expect(resolveRepoConfig(config, "/work/rex-provider")).toMatchObject(rex);
    expect(resolveRepoConfig(config, "/work/model")).toMatchObject({ ...rex, model: "haiku" });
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

  it("reads rex_worktree_setup per repo only", () => {
    const command = "pnpm install --frozen-lockfile";

    expect(parseRepoConfigValue("rex_worktree_setup", ` ${command} `)).toEqual({
      ok: true,
      value: command,
    });
    expect(parseRepoConfigValue("rex_worktree_setup", " ").ok).toBe(false);

    const config = resolveConfig({
      rex_worktree_setup: "global",
      repos: {
        "/work/app": { rex_worktree_setup: command },
        "/work/blank": { rex_worktree_setup: " " },
      },
    });

    expect(config).not.toHaveProperty("rex_worktree_setup");
    expect(resolveRepoConfig(config, "/work/app").rex_worktree_setup).toBe(command);
    expect(resolveRepoConfig(config, "/work/blank")).not.toHaveProperty("rex_worktree_setup");
    expect(resolveRepoConfig(config, "/work/other")).not.toHaveProperty("rex_worktree_setup");

    expect(CONFIG_JSON_SCHEMA.properties).not.toHaveProperty("rex_worktree_setup");
    expect(unknownConfigKey("rex_worktree_setup")).toMatch(/--repo/);
  });

  it("validates server profile names", () => {
    expect(validateServerName("prod")).toEqual({ ok: true, value: "prod" });
    expect(validateServerName("mac-studio_01")).toEqual({ ok: true, value: "mac-studio_01" });
    expect(validateServerName(" 0_dev ")).toEqual({ ok: true, value: "0_dev" });

    for (const invalid of [
      "",
      "   ",
      LOCAL_SERVER,
      "Prod",
      "my server",
      "a.b",
      "-flag",
      "_dev",
      "__proto__",
      "a/b",
    ]) {
      expect(validateServerName(invalid).ok).toBe(false);
    }

    const withProto = resolveConfig(JSON.parse('{"servers":{"__proto__":{"ssh":"a@b"}}}'));

    expect(withProto.servers).toEqual({});
    expect(Object.getPrototypeOf(withProto.servers)).toBe(Object.prototype);
  });

  it("parses workerName, activeServer, and servers and drops invalid entries", () => {
    const config = resolveConfig({
      workerName: " mac-studio ",
      activeServer: "prod",
      servers: {
        prod: { ssh: " dev@prod.example.com " },
        local: { ssh: "ignored@host" },
        BadName: { ssh: "ignored@host" },
        blank: { ssh: "   " },
        broken: "nope",
      },
    });

    expect(config.workerName).toBe("mac-studio");
    expect(config.activeServer).toBe("prod");
    expect(config.servers).toEqual({ prod: { ssh: "dev@prod.example.com" } });

    expect(resolveConfig({ workerName: "   ", activeServer: "missing" })).toMatchObject({
      activeServer: LOCAL_SERVER,
      servers: {},
    });
    expect(resolveConfig({ workerName: 123 })).not.toHaveProperty("workerName");
    expect(parseConfigValue("workerName", " laptop ")).toEqual({ ok: true, value: "laptop" });
    expect(parseConfigValue("workerName", " ").ok).toBe(false);
    expect(parseConfigValue("workerName", null).ok).toBe(false);
    expect(unknownConfigKey("activeServer")).toMatch(/openmill server/);
    expect(unknownConfigKey("servers")).toMatch(/openmill server/);
  });

  it("documents every key in the JSON schema", () => {
    const { properties } = CONFIG_JSON_SCHEMA;
    const repoProperties = properties.repos.additionalProperties.properties;

    expect(CONFIG_JSON_SCHEMA.$schema).toBe("https://json-schema.org/draft/2020-12/schema");
    expect(Object.keys(properties)).toEqual(
      expect.arrayContaining([
        ...CONFIG_KEYS,
        "setupComplete",
        "workerName",
        "activeServer",
        "servers",
        "runner",
        "prompts",
        "repos",
      ]),
    );
    expect(Object.keys(repoProperties)).toEqual(
      expect.arrayContaining([...REPO_CONFIG_KEYS, "prompts"]),
    );
    expect(Object.keys(properties.prompts.properties)).toEqual([...PROMPT_KINDS]);
  });
});
