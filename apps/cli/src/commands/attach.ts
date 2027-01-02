import { existsSync } from "node:fs";
import { RUNNER_LABELS, type SessionAttachTarget } from "@openmill/core";
import { Command } from "commander";
import { resolveJob } from "../lib/job-picker.ts";
import { openUrl, runAttached } from "../lib/system.ts";

interface AttachFlags {
  repo?: string;
  print?: boolean;
  json?: boolean;
}

function targetText(target: SessionAttachTarget): string {
  switch (target.kind) {
    case "command":
      return target.display;
    case "url":
      return target.url;
    case "label":
      return target.label;
  }
}

async function runTarget({
  command: [command, ...args],
  cwd,
}: Extract<SessionAttachTarget, { kind: "command" }>): Promise<void> {
  if (!command) {
    throw new Error("the runner returned an empty attach command");
  }

  // Otherwise spawn reports the command itself as missing.
  if (cwd !== undefined && !existsSync(cwd)) {
    throw new Error(`the job's worktree is gone: ${cwd}`);
  }

  process.exitCode = await runAttached(command, args, { cwd });
}

export function attachCommand(): Command {
  return new Command("attach")
    .alias("open")
    .description("open a job's agent session")
    .argument("[id]")
    .option("--repo <path>", "look for the job in the repo at this path")
    .option("--print", "print the session's command, URL, or location without opening it")
    .option("--json", "print how to open the session as JSON without opening it")
    .action(async (id: string | undefined, flags: AttachFlags) => {
      const resolved = await resolveJob(id, "attach to", flags.repo);

      if (!resolved) {
        return;
      }

      const { client, job } = resolved;
      const open = !flags.print && !flags.json;
      const result = await client.jobs.attach(job.id, job.selector, { focus: open });
      const { target } = result;

      if (flags.json) {
        console.log(JSON.stringify(result, null, 2));

        return;
      }

      if (flags.print) {
        console.log(targetText(target));

        return;
      }

      switch (target.kind) {
        case "command":
          return runTarget(target);
        case "url":
          console.log(target.url);

          return openUrl(target.url);
        case "label": {
          const runner = RUNNER_LABELS[result.runner];

          console.log(
            result.focused
              ? `selected ${target.label} in ${runner}`
              : `find ${result.id} in ${runner} at ${target.label}`,
          );
        }
      }
    });
}
