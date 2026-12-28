import { resolvePaths } from "@openmill/core";
import { Command } from "commander";
import {
  installSkill,
  readBundledSkill,
  selectSkillDirs,
  uninstallSkills,
  type InstallSkillOptions,
} from "../lib/skill.ts";
import { collectOption } from "../lib/target.ts";
import { isInteractive, warn } from "../lib/ui.ts";

interface DirOption {
  dir: string[];
}

async function install({ dir, ...options }: DirOption & InstallSkillOptions): Promise<void> {
  if (dir.length === 0 && !isInteractive()) {
    throw new Error(
      "pass --dir <path> to say where to install the skill, such as ~/.agents/skills",
    );
  }

  const dirs = dir.length > 0 ? dir : await selectSkillDirs("Where should the skill go?");

  if (dirs.length === 0) {
    console.log("nothing installed");
  }

  for (const target of dirs) {
    const { path, result } = await installSkill(resolvePaths(), target, options);

    if (result === "unmanaged") {
      warn(
        `skipped ${path}, which openmill didn't create or you edited. Use --force to replace it.`,
      );
      process.exitCode = 1;
    } else {
      console.log(`${result} ${path}`);
    }
  }
}

async function uninstall({ dir }: DirOption): Promise<void> {
  const results = await uninstallSkills(resolvePaths(), dir.length > 0 ? dir : undefined);

  if (results.length === 0) {
    console.log("no installed skills");
  }

  for (const { path, result } of results) {
    if (result === "unmanaged") {
      warn(`kept ${path}, which openmill didn't create or you edited`);
      process.exitCode = 1;
    } else {
      console.log(`${result} ${path}`);
    }
  }
}

export function skillCommand(): Command {
  return new Command("skill")
    .description("show, install, or uninstall the openmill agent skill")
    .addCommand(
      new Command("show").description("print the bundled SKILL.md").action(async () => {
        process.stdout.write(await readBundledSkill());
      }),
    )
    .addCommand(
      new Command("install")
        .description("install the skill into your agents' user-level skill directories")
        .option("--dir <path>", "skills directory to install into (repeatable)", collectOption, [])
        .option("--copy", "copy the skill instead of linking to the current release", false)
        .option("--force", "replace an openmill skill that openmill doesn't manage", false)
        .action(install),
    )
    .addCommand(
      new Command("uninstall")
        .description("remove skills that openmill installed")
        .option(
          "--dir <path>",
          "only remove from this skills directory (repeatable)",
          collectOption,
          [],
        )
        .action(uninstall),
    );
}
