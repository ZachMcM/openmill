import { existsSync, realpathSync } from "node:fs";
import { cp, lstat, mkdir, readlink, rm, symlink } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { VERIFY_SKILL, verifySkillDir } from "@openmill/assets";
import type { SkillInstallMethod, SkillTarget } from "@openmill/core";

const TARGET_SKILL_DIRS: Record<SkillTarget, string[]> = {
  claude: [".claude", "skills"],
  codex: [".codex", "skills"],
  antigravity: [".gemini", "config", "skills"],
};

export interface SkillInstallOptions {
  method: SkillInstallMethod;
  targets: readonly SkillTarget[];
  homeDir?: string;
  sourceDir?: string;
}

export interface SkillUninstallOptions {
  targets: readonly SkillTarget[];
  homeDir?: string;
}

export type SkillInstallResult = Record<SkillTarget, "installed" | "shared" | "skipped">;

export function canonicalSkillsDir(homeDir = homedir()): string {
  return join(homeDir, ".agents", "skills");
}

export function targetSkillDir(target: SkillTarget, homeDir = homedir()): string {
  return join(homeDir, ...TARGET_SKILL_DIRS[target], VERIFY_SKILL);
}

function realDir(path: string): string {
  return existsSync(path) ? realpathSync(path) : resolve(path);
}

async function replace(path: string): Promise<void> {
  await rm(path, { recursive: true, force: true });
  await mkdir(dirname(path), { recursive: true });
}

export async function installVerifySkill({
  method,
  targets,
  homeDir = homedir(),
  sourceDir = verifySkillDir,
}: SkillInstallOptions): Promise<Partial<SkillInstallResult>> {
  const result: Partial<SkillInstallResult> = {};
  const canonical = join(canonicalSkillsDir(homeDir), VERIFY_SKILL);
  const written = new Set<string>();

  if (method === "symlink") {
    await replace(canonical);
    await cp(sourceDir, canonical, { recursive: true });
    written.add(realDir(dirname(canonical)));
  }

  for (const target of targets) {
    const path = targetSkillDir(target, homeDir);
    const parent = realDir(dirname(path));

    if (written.has(parent)) {
      result[target] = method === "symlink" ? "shared" : "skipped";
      continue;
    }

    await replace(path);

    if (method === "symlink") {
      await symlink(canonical, path, "dir");
    } else {
      await cp(sourceDir, path, { recursive: true });
    }

    written.add(realDir(dirname(path)));
    result[target] = "installed";
  }

  return result;
}

export async function uninstallVerifySkill({
  targets,
  homeDir = homedir(),
}: SkillUninstallOptions): Promise<void> {
  const canonical = join(canonicalSkillsDir(homeDir), VERIFY_SKILL);
  let linked = false;

  for (const target of targets) {
    const path = targetSkillDir(target, homeDir);
    const stat = await lstat(path).catch(() => undefined);

    if (stat?.isSymbolicLink()) {
      if (resolve(dirname(path), await readlink(path)) !== canonical) {
        continue;
      }

      linked = true;
    }

    if (realDir(dirname(path)) === realDir(dirname(canonical))) {
      linked = true;
      continue;
    }

    await rm(path, { recursive: true, force: true });
  }

  if (linked) {
    await rm(canonical, { recursive: true, force: true });
  }
}
