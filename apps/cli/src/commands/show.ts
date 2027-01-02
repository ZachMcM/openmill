import { attachHint } from "@openmill/core";
import { Command } from "commander";
import pc from "picocolors";
import { resolveJob } from "../lib/job-picker.ts";
import { branchLabel, workerLabel } from "../lib/jobs.ts";
import { formatFields, formatRuns } from "../lib/output.ts";
import { settingFields } from "../lib/settings.ts";
import { state } from "../lib/ui.ts";

export function showCommand(): Command {
  return new Command("show")
    .description("show a job and its agent thread")
    .argument("[id]")
    .option("--runs", "include the job's run history")
    .option("--json", "print the job and its run history as JSON")
    .action(async (id: string | undefined, flags: { runs?: boolean; json?: boolean }) => {
      const resolved = await resolveJob(id, "show");

      if (!resolved) {
        return;
      }

      const { client, job: ref } = resolved;
      const job = await client.jobs.get(ref.id, ref.selector);

      if (flags.json) {
        console.log(JSON.stringify(job, null, 2));

        return;
      }

      const targetLabel =
        job.targetKind === "none" ? "interactive" : `${job.targetKind}: ${job.targetRef ?? ""}`;
      const mode: Array<[string, string]> = job.interactive ? [["mode", "interactive"]] : [];
      const link: Array<[string, string]> = job.threadLink ? [["threadLink", job.threadLink]] : [];
      const hint = attachHint(job);
      const attach: Array<[string, string]> = hint ? [["attach", hint]] : [];
      const title: Array<[string, string]> = job.prTitle ? [["title", job.prTitle]] : [];
      const fields: Array<[string, string]> = [
        ["id", pc.bold(job.id)],
        ["repo", job.repo],
        ["worker", workerLabel(job)],
        ["target", targetLabel],
        ...mode,
        ["deps", job.dependsOn.join(", ") || "-"],
        ["state", `${state(job.state)}${job.reason ? ` (${job.reason})` : ""}`],
        ["branch", branchLabel(job)],
        ["worktree", job.worktree],
        ...settingFields(job),
        ["session", job.sessionLabel ?? "-"],
        ["thread", job.threadId ?? "-"],
        ...link,
        ...attach,
        ["pr", job.prUrl ?? "-"],
        ...title,
        ["result", job.lastResult ? JSON.stringify(job.lastResult) : "-"],
      ];

      console.log(formatFields(fields));

      if (flags.runs) {
        console.log(`\n${formatRuns(job.runs, job.state)}`);
      }
    });
}
