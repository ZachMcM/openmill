import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import {
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as p from "@clack/prompts";
import type { Paths } from "@openmill/core";
import { answer } from "./ui.ts";
import { isInside } from "./versions.ts";

const SKILL_FILE = "SKILL.md";

// The first path is where tsdown copies the skill, relative to dist/bin. The second is the source.
const bundledSkill = ["../skills/openmill/SKILL.md", "../../../../skills/openmill/SKILL.md"]
  .map((path) => fileURLToPath(new URL(path, import.meta.url)))
  .find((path) => existsSync(path));

interface InstalledSkill {
  path: string;
  // Set for copies only, to tell whether the user has edited one.
  sha256?: string;
}

export function readBundledSkill(): Promise<string> {
  if (!bundledSkill) {
    throw new Error("this openmill build is missing its SKILL.md");
  }

  return readFile(bundledSkill, "utf8");
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

async function readManifest(paths: Paths): Promise<InstalledSkill[]> {
  if (!existsSync(paths.installedSkills)) {
    return [];
  }

  return JSON.parse(await readFile(paths.installedSkills, "utf8")) as InstalledSkill[];
}

async function writeManifest(paths: Paths, skills: InstalledSkill[]): Promise<void> {
  if (skills.length === 0) {
    await rm(paths.installedSkills, { force: true });

    return;
  }

  await mkdir(paths.home, { recursive: true, mode: 0o700 });
  await writeFile(paths.installedSkills, `${JSON.stringify(skills, null, 2)}\n`);
}

// Skill directories are often symlinks to one another, so resolve them to record each skill once.
async function skillPath(dir: string): Promise<string> {
  return join(await realpath(dir).catch(() => resolve(dir)), "openmill");
}

async function inspect(
  path: string,
  paths: Paths,
  recorded: InstalledSkill | undefined,
): Promise<"missing" | "managed" | "unmanaged"> {
  const stats = await lstat(path).catch(() => undefined);

  if (!stats) {
    return "missing";
  }

  if (stats.isSymbolicLink()) {
    const target = resolve(dirname(path), await readlink(path));

    return isInside(target, paths.home) ? "managed" : "unmanaged";
  }

  if (!recorded?.sha256 || !stats.isDirectory()) {
    return "unmanaged";
  }

  const entries = await readdir(path);
  const untouched =
    entries.length === 1 &&
    entries[0] === SKILL_FILE &&
    sha256(await readFile(join(path, SKILL_FILE), "utf8")) === recorded.sha256;

  return untouched ? "managed" : "unmanaged";
}

export interface InstallSkillOptions {
  copy?: boolean;
  force?: boolean;
}

export async function installSkill(
  paths: Paths,
  dir: string,
  { copy = false, force = false }: InstallSkillOptions = {},
): Promise<{ path: string; result: "linked" | "copied" | "unmanaged" }> {
  const content = await readBundledSkill();

  await mkdir(dir, { recursive: true });

  const path = await skillPath(dir);
  const manifest = await readManifest(paths);
  const recorded = manifest.find((skill) => skill.path === path);

  if (!force && (await inspect(path, paths, recorded)) === "unmanaged") {
    return { path, result: "unmanaged" };
  }

  await rm(path, { recursive: true, force: true });

  // Link the directory, not SKILL.md, because Codex ignores a symlinked SKILL.md.
  const released = resolve(paths.home, "current", "dist", "skills", "openmill");
  const link = !copy && existsSync(join(released, SKILL_FILE));

  if (link) {
    await symlink(released, path);
  } else {
    await mkdir(path);
    await writeFile(join(path, SKILL_FILE), content);
  }

  await writeManifest(paths, [
    ...manifest.filter((skill) => skill !== recorded),
    link ? { path } : { path, sha256: sha256(content) },
  ]);

  return { path, result: link ? "linked" : "copied" };
}

// Links follow the current release on their own, so this only rewrites copies.
export async function refreshCopiedSkills(paths: Paths): Promise<string[]> {
  const manifest = await readManifest(paths);

  if (manifest.length === 0) {
    return [];
  }

  const content = await readBundledSkill();
  const hash = sha256(content);
  const refreshed: string[] = [];

  for (const skill of manifest) {
    if (
      skill.sha256 &&
      skill.sha256 !== hash &&
      (await inspect(skill.path, paths, skill)) === "managed"
    ) {
      await writeFile(join(skill.path, SKILL_FILE), content);
      skill.sha256 = hash;
      refreshed.push(skill.path);
    }
  }

  await writeManifest(paths, manifest);

  return refreshed;
}

export async function uninstallSkills(
  paths: Paths,
  dirs?: string[],
): Promise<{ path: string; result: "removed" | "missing" | "unmanaged" }[]> {
  const manifest = await readManifest(paths);
  const targets = dirs
    ? await Promise.all(dirs.map(skillPath))
    : manifest.map((skill) => skill.path);
  const results: Awaited<ReturnType<typeof uninstallSkills>> = [];

  for (const path of new Set(targets)) {
    const status = await inspect(
      path,
      paths,
      manifest.find((skill) => skill.path === path),
    );

    if (status === "managed") {
      await rm(path, { recursive: true });
    }

    results.push({ path, result: status === "managed" ? "removed" : status });
  }

  await writeManifest(
    paths,
    manifest.filter((skill) => !targets.includes(skill.path)),
  );

  return results;
}

export async function selectSkillDirs(message: string): Promise<string[]> {
  const home = homedir();
  const agents = join(home, ".agents", "skills");
  const claude = join(home, ".claude");
  const gemini = join(home, ".gemini");
  const options = [
    { value: agents, hint: "Codex, Pi, and other agents", detected: true },
    { value: join(claude, "skills"), hint: "Claude Code", detected: existsSync(claude) },
    { value: join(gemini, "config", "skills"), hint: "Antigravity", detected: existsSync(gemini) },
  ];

  return answer(
    await p.multiselect({
      message,
      options: options.map(({ value, hint }) => ({ value, label: value, hint })),
      initialValues: options.filter((option) => option.detected).map((option) => option.value),
      required: false,
    }),
  );
}
