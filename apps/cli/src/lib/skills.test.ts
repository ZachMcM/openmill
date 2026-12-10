import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  MANAGED_MARKER,
  canonicalSkillsDir,
  detectSkillTargets,
  installVerifySkill,
  targetSkillDir,
  uninstallVerifySkill,
} from "./skills.ts";

let home: string;
let source: string;

const ALL = ["claude", "codex", "antigravity"] as const;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "openmill-skills-"));
  source = join(home, "source");
  mkdirSync(source);
  writeFileSync(join(source, "SKILL.md"), "# verify\n");
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

function skillText(dir: string): string {
  return readFileSync(join(dir, "SKILL.md"), "utf8");
}

describe("installVerifySkill", () => {
  it("copies the skill to ~/.agents/skills and links each target to it", async () => {
    const { targets: result } = await installVerifySkill({
      method: "symlink",
      targets: ALL,
      homeDir: home,
      sourceDir: source,
    });
    const canonical = join(canonicalSkillsDir(home), "openmill-verify");

    expect(existsSync(join(canonical, MANAGED_MARKER))).toBe(true);
    expect(result).toEqual({ claude: "installed", codex: "installed", antigravity: "installed" });
    expect(skillText(canonical)).toBe("# verify\n");

    for (const target of ALL) {
      const path = targetSkillDir(target, home);

      expect(lstatSync(path).isSymbolicLink()).toBe(true);
      expect(realpathSync(path)).toBe(realpathSync(canonical));
    }

    expect(targetSkillDir("antigravity", home)).toBe(
      join(home, ".gemini", "config", "skills", "openmill-verify"),
    );
  });

  it("copies the skill into each target folder in copy mode", async () => {
    await installVerifySkill({
      method: "copy",
      targets: ["claude", "codex"],
      homeDir: home,
      sourceDir: source,
    });

    for (const target of ["claude", "codex"] as const) {
      const path = targetSkillDir(target, home);

      expect(lstatSync(path).isDirectory()).toBe(true);
      expect(skillText(path)).toBe("# verify\n");
      expect(existsSync(join(path, MANAGED_MARKER))).toBe(true);
    }

    expect(existsSync(canonicalSkillsDir(home))).toBe(false);
    expect(existsSync(targetSkillDir("antigravity", home))).toBe(false);
  });

  it("refreshes an existing install in place", async () => {
    await installVerifySkill({
      method: "copy",
      targets: ["claude"],
      homeDir: home,
      sourceDir: source,
    });
    writeFileSync(join(source, "SKILL.md"), "# verify v2\n");
    await installVerifySkill({
      method: "symlink",
      targets: ["claude"],
      homeDir: home,
      sourceDir: source,
    });

    expect(lstatSync(targetSkillDir("claude", home)).isSymbolicLink()).toBe(true);
    expect(skillText(targetSkillDir("claude", home))).toBe("# verify v2\n");
  });

  it("doesn't link a target whose skills folder already is ~/.agents/skills", async () => {
    const agents = canonicalSkillsDir(home);

    mkdirSync(agents, { recursive: true });
    mkdirSync(join(home, ".gemini", "config"), { recursive: true });
    symlinkSync(agents, join(home, ".gemini", "config", "skills"), "dir");

    const { targets: result } = await installVerifySkill({
      method: "symlink",
      targets: ALL,
      homeDir: home,
      sourceDir: source,
    });
    const canonical = join(agents, "openmill-verify");

    expect(result.antigravity).toBe("shared");
    expect(lstatSync(canonical).isDirectory()).toBe(true);
    expect(skillText(targetSkillDir("antigravity", home))).toBe("# verify\n");
  });

  it("copies once into folders that resolve to the same place", async () => {
    mkdirSync(join(home, ".claude", "skills"), { recursive: true });
    mkdirSync(join(home, ".codex"), { recursive: true });
    symlinkSync(join(home, ".claude", "skills"), join(home, ".codex", "skills"), "dir");

    const { targets: result } = await installVerifySkill({
      method: "copy",
      targets: ["claude", "codex"],
      homeDir: home,
      sourceDir: source,
    });

    expect(result).toEqual({ claude: "installed", codex: "skipped" });
    expect(skillText(targetSkillDir("codex", home))).toBe("# verify\n");
  });
});

describe("installVerifySkill ownership", () => {
  function userSkill(path: string): void {
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, "SKILL.md"), "# mine\n");
  }

  it("refuses to overwrite a skill folder the user created", async () => {
    const claude = targetSkillDir("claude", home);

    userSkill(claude);

    const report = await installVerifySkill({
      method: "copy",
      targets: ["claude", "codex"],
      homeDir: home,
      sourceDir: source,
    });

    expect(report).toEqual({
      targets: { claude: "conflict", codex: "installed" },
      conflicts: [claude],
    });
    expect(skillText(claude)).toBe("# mine\n");
  });

  it("refuses to replace a link that points somewhere else", async () => {
    const claude = targetSkillDir("claude", home);
    const elsewhere = join(home, "mine");

    userSkill(elsewhere);
    mkdirSync(join(home, ".claude", "skills"), { recursive: true });
    symlinkSync(elsewhere, claude, "dir");

    const report = await installVerifySkill({
      method: "symlink",
      targets: ["claude"],
      homeDir: home,
      sourceDir: source,
    });

    expect(report.targets.claude).toBe("conflict");
    expect(realpathSync(claude)).toBe(realpathSync(elsewhere));
  });

  it("leaves every target alone when the shared copy belongs to the user", async () => {
    const canonical = join(canonicalSkillsDir(home), "openmill-verify");

    userSkill(canonical);

    const report = await installVerifySkill({
      method: "symlink",
      targets: ["claude"],
      homeDir: home,
      sourceDir: source,
    });

    expect(report).toEqual({ targets: { claude: "conflict" }, conflicts: [canonical] });
    expect(skillText(canonical)).toBe("# mine\n");
    expect(existsSync(targetSkillDir("claude", home))).toBe(false);
  });
});

describe("detectSkillTargets", () => {
  it("returns only agents whose config folder exists", () => {
    expect(detectSkillTargets(home)).toEqual([]);

    mkdirSync(join(home, ".codex"));
    mkdirSync(join(home, ".gemini"));

    expect(detectSkillTargets(home)).toEqual(["codex", "antigravity"]);
  });
});

describe("uninstallVerifySkill", () => {
  it("keeps a skill folder the user created", async () => {
    const claude = targetSkillDir("claude", home);

    mkdirSync(claude, { recursive: true });
    writeFileSync(join(claude, "SKILL.md"), "# mine\n");

    const conflicts = await uninstallVerifySkill({ targets: ["claude", "codex"], homeDir: home });

    expect(conflicts).toEqual([claude]);
    expect(skillText(claude)).toBe("# mine\n");
  });

  it("removes links, copies, and the shared copy", async () => {
    await installVerifySkill({
      method: "symlink",
      targets: ["claude", "codex"],
      homeDir: home,
      sourceDir: source,
    });
    await installVerifySkill({
      method: "copy",
      targets: ["antigravity"],
      homeDir: home,
      sourceDir: source,
    });
    await uninstallVerifySkill({ targets: ALL, homeDir: home });

    for (const target of ALL) {
      expect(existsSync(targetSkillDir(target, home))).toBe(false);
    }

    expect(existsSync(join(canonicalSkillsDir(home), "openmill-verify"))).toBe(false);
  });

  it("leaves a link that points somewhere else and a shared copy it didn't link", async () => {
    const elsewhere = join(home, "mine");
    const claude = targetSkillDir("claude", home);

    mkdirSync(elsewhere);
    mkdirSync(join(home, ".claude", "skills"), { recursive: true });
    symlinkSync(elsewhere, claude, "dir");
    mkdirSync(join(canonicalSkillsDir(home), "openmill-verify"), { recursive: true });

    const conflicts = await uninstallVerifySkill({ targets: ["claude"], homeDir: home });

    expect(conflicts).toEqual([claude]);
    expect(lstatSync(claude).isSymbolicLink()).toBe(true);
    expect(existsSync(join(canonicalSkillsDir(home), "openmill-verify"))).toBe(true);
  });
});
