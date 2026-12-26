import { RUNNER_LABELS } from "@openmill/core";
import { Command } from "commander";
import pc from "picocolors";
import { resolveJob } from "../lib/job-picker.ts";
import { state } from "../lib/ui.ts";

export function showCommand(): Command {
  return new Command("show")
    .description("show a job and its agent thread")
    .argument("[id]")
    .action(async (id: string | undefined) => {
      const resolved = await resolveJob(id, "show");

      if (!resolved) {
        return;
      }

      const { client, job: ref } = resolved;
      const job = await client.jobs.get(ref.id, ref.repo);
      const targetLabel =
        job.targetKind === "none" ? "interactive" : `${job.targetKind}: ${job.targetRef ?? ""}`;
      const mode: Array<[string, string]> = job.interactive ? [["mode", "interactive"]] : [];
      const unset = pc.dim(job.runner === "t3" ? "(T3 Code default)" : "(agent default)");
      const link: Array<[string, string]> = job.threadLink ? [["threadLink", job.threadLink]] : [];
      const fields: Array<[string, string]> = [
        ["id", pc.bold(job.id)],
        ["repo", job.repo],
        ["target", targetLabel],
        ...mode,
        ["deps", job.dependsOn.length > 0 ? job.dependsOn.join(", ") : "-"],
        ["state", `${state(job.state)}${job.reason ? ` (${job.reason})` : ""}`],
        ["branch", `${job.branch}${job.prBaseBranch ? ` -> ${job.prBaseBranch}` : ""}`],
        ["worktree", job.worktree],
        ["runner", RUNNER_LABELS[job.runner]],
        ["provider", job.provider ?? unset],
        ["model", job.model ?? unset],
        ["effort", job.effort ?? unset],
        ["thread", job.threadId ?? "-"],
        ...link,
        ["pr", job.prUrl ?? "-"],
        ["result", job.lastResult ? JSON.stringify(job.lastResult) : "-"],
      ];

      console.log(
        fields.map(([label, value]) => `${pc.dim(`${label}:`.padEnd(12))}${value}`).join("\n"),
      );
    });
}
