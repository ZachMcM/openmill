import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  readConfig,
  writeConfigValue,
  writeRepoConfigValue,
  writeSetupFields,
} from "./config-store.ts";

let dir: string;
let path: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "openmill-config-"));
  path = join(dir, "config.json");
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

function save(config: unknown): void {
  writeFileSync(path, JSON.stringify(config));
}

function stored(): Record<string, unknown> {
  return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
}

it("keeps null through a write and read, and removes it when unset", async () => {
  save({ runner: "rex", model: "opus" });

  await writeRepoConfigValue(path, "/work/app", "model", null);
  expect(stored().repos).toEqual({ "/work/app": { model: null } });
  expect((await readConfig(path)).repos).toEqual({ "/work/app": { model: null } });

  await writeRepoConfigValue(path, "/work/app", "model", undefined);
  expect(stored()).not.toHaveProperty("repos");
});

it("removes settings that belong to a replaced agent", async () => {
  const rex = { runner: "rex", agent: "claude", model: "opus", effort: "high" };

  save(rex);
  await writeSetupFields(path, { runner: "rex", agent: "claude" });
  await writeSetupFields(path, { setupComplete: true });
  expect(stored()).toMatchObject(rex);

  await writeSetupFields(path, { runner: "rex", agent: "codex" });
  expect(stored()).toMatchObject({ runner: "rex", agent: "codex" });
  expect(stored()).not.toHaveProperty("model");
  expect(stored()).not.toHaveProperty("effort");
});

it("removes only the settings saved for the agent that a config edit replaces", async () => {
  const app = "/work/app";
  const repo = async () => (await readConfig(path)).repos?.[app];
  const rex = { runner: "rex", agent: "claude", model: "opus", effort: "high" };

  save({
    ...rex,
    repos: { [app]: { agent: "claude", model: "sonnet", effort: "low", base: "dev" } },
  });

  await writeConfigValue(path, "model", "haiku");
  expect(stored()).toMatchObject({ model: "haiku", effort: "high" });

  await writeRepoConfigValue(path, app, "agent", undefined);
  expect(await repo()).toEqual({ model: "sonnet", effort: "low", base: "dev" });

  await writeRepoConfigValue(path, app, "agent", "codex");
  expect(await repo()).toEqual({ agent: "codex", base: "dev" });

  await writeConfigValue(path, "agent", null);
  expect(stored()).toMatchObject({ runner: "rex", agent: null });
  expect(stored()).not.toHaveProperty("model");
  expect(stored()).not.toHaveProperty("effort");
});

it("removes old T3 Code settings on the first write and keeps the ones saved after it", async () => {
  save({
    setupComplete: true,
    agent: "claudeAgent",
    model: "opus",
    prompts: { feature: "Mine." },
    repos: { "/work/app": { runner: "t3", agent: "codex", model: "gpt", base: "dev" } },
  });

  await writeConfigValue(path, "agent", "claude");
  await writeConfigValue(path, "model", "sonnet");

  expect(stored()).toEqual({
    $schema: "./config.schema.json",
    setupComplete: true,
    runner: "rex",
    agent: "claude",
    model: "sonnet",
    prompts: { feature: "Mine." },
    repos: { "/work/app": { base: "dev" } },
  });
});
