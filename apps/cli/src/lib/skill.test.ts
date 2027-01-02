import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseBatchJson, resolvePaths, type Paths } from "@openmill/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createProgram } from "../program.ts";
import { installSkill, readBundledSkill, refreshCopiedSkills, uninstallSkills } from "./skill.ts";

describe("SKILL.md", () => {
  it("has a batch example openmill accepts", async () => {
    const example = /```sh\n[^\n]*<<'JSON'\n([\s\S]*?)\nJSON\n```/.exec(await readBundledSkill());

    expect(parseBatchJson(example?.[1] ?? "")).toMatchObject({ ok: true });
  });

  it("only references real commands", async () => {
    const code = (await readBundledSkill()).match(/```[\s\S]*?```|`[^`]+`/g) ?? [];
    const used = code.flatMap((block) =>
      [...block.matchAll(/\bopenmill ([a-z-]+)/g)].map((match) => match[1]),
    );
    const commands = createProgram().commands.flatMap((command) => [
      command.name(),
      ...command.aliases(),
    ]);

    expect(used).toContain("add");
    expect(commands).toEqual(expect.arrayContaining(used));
  });
});

describe("skill install", () => {
  let root: string;
  let paths: Paths;
  let dir: string;
  let skill: string;
  let released: string;

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "openmill-skill-")));
    vi.stubEnv("OPENMILL_HOME", join(root, "home"));
    paths = resolvePaths();
    dir = join(root, "skills");
    skill = join(dir, "openmill");
    released = join(paths.home, "current", "dist", "skills", "openmill");
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  });

  async function release(): Promise<void> {
    await mkdir(released, { recursive: true });
    await writeFile(join(released, "SKILL.md"), "released");
  }

  it("links to the current release and removes the link after the release is gone", async () => {
    await release();

    expect(await installSkill(paths, dir)).toEqual({ path: skill, result: "linked" });
    expect(await readFile(join(skill, "SKILL.md"), "utf8")).toBe("released");

    await rm(join(paths.home, "current"), { recursive: true });

    expect(await uninstallSkills(paths)).toEqual([{ path: skill, result: "removed" }]);
    await expect(lstat(skill)).rejects.toThrow("ENOENT");
    expect(existsSync(paths.installedSkills)).toBe(false);
  });

  it("copies without a release or with copy, and removes the copy", async () => {
    expect(await installSkill(paths, dir)).toMatchObject({ result: "copied" });

    await release();

    expect(await installSkill(paths, dir, { copy: true })).toMatchObject({ result: "copied" });
    expect((await lstat(skill)).isSymbolicLink()).toBe(false);
    expect(await uninstallSkills(paths, [dir])).toEqual([{ path: skill, result: "removed" }]);
    expect(existsSync(skill)).toBe(false);
  });

  it("leaves unmanaged skills alone unless forced", async () => {
    const other = join(root, "other");

    await mkdir(dir);
    await mkdir(other);
    await writeFile(join(other, "SKILL.md"), "mine");
    await symlink(other, skill);

    expect(await installSkill(paths, dir)).toMatchObject({ result: "unmanaged" });
    expect(await uninstallSkills(paths, [dir])).toEqual([{ path: skill, result: "unmanaged" }]);
    expect(await readFile(join(skill, "SKILL.md"), "utf8")).toBe("mine");

    expect(await installSkill(paths, dir, { force: true })).toMatchObject({ result: "copied" });
    expect(await readFile(join(other, "SKILL.md"), "utf8")).toBe("mine");
  });

  it("refreshes outdated copies but not edited ones", async () => {
    const edited = join(root, "edited");

    await installSkill(paths, dir);
    await installSkill(paths, edited);

    // Pretend an older release wrote both copies.
    const current = await readBundledSkill();
    const manifest = await readFile(paths.installedSkills, "utf8");
    const oldHash = createHash("sha256").update("old").digest("hex");

    await writeFile(paths.installedSkills, manifest.replaceAll(/[0-9a-f]{64}/g, oldHash));
    await writeFile(join(skill, "SKILL.md"), "old");
    await writeFile(join(edited, "openmill", "SKILL.md"), "old, edited");

    expect(await refreshCopiedSkills(paths)).toEqual([skill]);
    expect(await readFile(join(skill, "SKILL.md"), "utf8")).toBe(current);
    expect(await uninstallSkills(paths)).toEqual([
      { path: skill, result: "removed" },
      { path: join(edited, "openmill"), result: "unmanaged" },
    ]);
    expect(await readFile(join(edited, "openmill", "SKILL.md"), "utf8")).toBe("old, edited");
  });

  it("records one skill when two directories are the same place", async () => {
    const alias = join(root, "alias");

    await mkdir(dir);
    await symlink(dir, alias);
    await installSkill(paths, dir);

    expect(await installSkill(paths, alias)).toEqual({ path: skill, result: "copied" });
    expect(await uninstallSkills(paths, [dir, alias])).toEqual([
      { path: skill, result: "removed" },
    ]);
  });
});
