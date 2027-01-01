import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  createConfigStore,
  readConfig,
  readOrCreateWorkerId,
  resolveWorkerName,
  setActiveServer,
  unsetConfigValue,
  writeConfigValue,
  writeRepoConfigValue,
  writeRunnerSettings,
  writeServerProfiles,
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

it("manages server profiles, activeServer, runner settings, and unset helpers", async () => {
  const afterProfiles = await writeServerProfiles(path, {
    prod: { ssh: " dev@prod.example.com " },
  });

  expect(afterProfiles.servers).toEqual({ prod: { ssh: "dev@prod.example.com" } });
  expect(afterProfiles.activeServer).toBe("local");

  const active = await setActiveServer(path, "prod");

  expect(active.activeServer).toBe("prod");
  await expect(setActiveServer(path, "missing")).rejects.toThrow(/unknown server/);
  expect(() =>
    writeServerProfiles(path, Object.fromEntries([["__proto__", { ssh: "user@host" }]])),
  ).toThrow(/invalid server name/);

  const cleared = await writeServerProfiles(path, {});

  expect(cleared.servers).toEqual({});
  expect(cleared.activeServer).toBe("local");

  await writeRunnerSettings(path, { runner: "rex", agent: "codex" });
  await writeConfigValue(path, "workerName", "mac-studio");
  expect((await readConfig(path)).workerName).toBe("mac-studio");

  await unsetConfigValue(path, "workerName");
  expect((await readConfig(path)).workerName).toBeUndefined();
});

it("persists workerId and cleans fallback hostnames for workerName", async () => {
  const idPath = join(dir, "worker-id");
  const first = await readOrCreateWorkerId(idPath);
  const second = await readOrCreateWorkerId(idPath);

  expect(first).toBe(second);
  expect(first).toMatch(/^[0-9a-f-]{36}$/);

  expect(resolveWorkerName({ workerName: "studio" }, "ignored.local")).toBe("studio");
  expect(resolveWorkerName({}, "Zachs-MacBook-Pro.local")).toBe("Zachs-MacBook-Pro");
  expect(resolveWorkerName({}, "dev-box.tail123.ts.net")).toBe("dev-box");
  expect(resolveWorkerName({}, "   ")).toBe("worker");
});

it("reloads config and fires onChange when config.json is modified on disk", async () => {
  let changed = Promise.withResolvers<void>();
  const store = await createConfigStore(path, {
    onChange: () => changed.resolve(),
  });

  try {
    expect(store.get().concurrency).toBe(2);

    await writeConfigValue(path, "concurrency", 5);
    await changed.promise;
    expect(store.get().concurrency).toBe(5);

    await writeConfigValue(path, "agent", "codex");
    expect((await store.refresh()).agent).toBe("codex");
    expect(store.get().agent).toBe("codex");
  } finally {
    store.close();
  }
});
