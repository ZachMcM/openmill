import { existsSync, realpathSync } from "node:fs";
import { cp, lstat, mkdir, readlink, rm, symlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { VERIFY_SKILL, verifySkillDir } from "@openmill/assets";
import { SKILL_TARGETS, type SkillInstallMethod, type SkillTarget } from "@openmill/core";

export const MANAGED_MARKER = ".openmill-managed";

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

export type SkillInstallStatus = "installed" | "shared" | "skipped" | "conflict";

export interface SkillInstallReport {
  targets: Partial<Record<SkillTarget, SkillInstallStatus>>;
  conflicts: string[];
}

type Ownership = "missing" | "link" | "copy" | "foreign";

export function canonicalSkillsDir(homeDir = homedir()): string {
  return join(homeDir, ".agents", "skills");
}

export function targetSkillDir(target: SkillTarget, homeDir = homedir()): string {
  return join(homeDir, ...TARGET_SKILL_DIRS[target], VERIFY_SKILL);
}

export function detectSkillTargets(homeDir = homedir()): SkillTarget[] {
  return SKILL_TARGETS.filter((target) =>
    existsSync(join(homeDir, TARGET_SKILL_DIRS[target][0] as string)),
  );
}

function realDir(path: string): string {
  return existsSync(path) ? realpathSync(path) : resolve(path);
}

async function ownership(path: string, canonical: string): Promise<Ownership> {
  const stat = await lstat(path).catch(() => undefined);

  if (!stat) {
    return "missing";
  }

  if (stat.isSymbolicLink()) {
    return resolve(dirname(path), await readlink(path)) === canonical ? "link" : "foreign";
  }

  return stat.isDirectory() && existsSync(join(path, MANAGED_MARKER)) ? "copy" : "foreign";
}

async function writeSkill(sourceDir: string, path: string): Promise<void> {
  await cp(sourceDir, path, { recursive: true });
  await writeFile(join(path, MANAGED_MARKER), "");
}

export async function installVerifySkill({
  method,
  targets,
  homeDir = homedir(),
  sourceDir = verifySkillDir,
}: SkillInstallOptions): Promise<SkillInstallReport> {
  const report: SkillInstallReport = { targets: {}, conflicts: [] };
  const canonical = join(canonicalSkillsDir(homeDir), VERIFY_SKILL);
  const written = new Set<string>();

  if (method === "symlink") {
    if ((await ownership(canonical, canonical)) === "foreign") {
      for (const target of targets) {
        report.targets[target] = "conflict";
      }

      report.conflicts.push(canonical);

      return report;
    }

    await rm(canonical, { recursive: true, force: true });
    await mkdir(dirname(canonical), { recursive: true });
    await writeSkill(sourceDir, canonical);
    written.add(realDir(dirname(canonical)));
  }

  for (const target of targets) {
    const path = targetSkillDir(target, homeDir);
    const parent = realDir(dirname(path));

    if (written.has(parent)) {
      report.targets[target] = method === "symlink" ? "shared" : "skipped";
      continue;
    }

    if ((await ownership(path, canonical)) === "foreign") {
      report.targets[target] = "conflict";
      report.conflicts.push(path);
      continue;
    }

    await rm(path, { recursive: true, force: true });
    await mkdir(dirname(path), { recursive: true });

    if (method === "symlink") {
      await symlink(canonical, path, "dir");
    } else {
      await writeSkill(sourceDir, path);
    }

    written.add(realDir(dirname(path)));
    report.targets[target] = "installed";
  }

  return report;
}

export async function uninstallVerifySkill({
  targets,
  homeDir = homedir(),
}: SkillUninstallOptions): Promise<string[]> {
  const canonical = join(canonicalSkillsDir(homeDir), VERIFY_SKILL);
  const conflicts: string[] = [];
  let linked = false;

  for (const target of targets) {
    const path = targetSkillDir(target, homeDir);

    if (realDir(dirname(path)) === realDir(dirname(canonical))) {
      linked = true;
      continue;
    }

    const owner = await ownership(path, canonical);

    if (owner === "foreign") {
      conflicts.push(path);
      continue;
    }

    if (owner === "link") {
      linked = true;
    }

    await rm(path, { recursive: true, force: true });
  }

  if (linked) {
    if ((await ownership(canonical, canonical)) === "foreign") {
      conflicts.push(canonical);
    } else {
      await rm(canonical, { recursive: true, force: true });
    }
  }

  return conflicts;
}
