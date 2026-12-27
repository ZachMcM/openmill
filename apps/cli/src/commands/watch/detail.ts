import { RUNNER_LABELS, type JobDetail, type JobSummary } from "@openmill/core";
import pc from "picocolors";
import { branchLabel } from "../../lib/jobs.ts";
import { formatFields } from "../../lib/output.ts";

function agentLabel({ provider, model, effort }: JobDetail): string {
  return [
    provider ?? "default provider",
    model ?? "default model",
    effort ?? "default effort",
  ].join(" / ");
}

// The summary fills in what it can while the detail loads, so the panel keeps its height.
export function formatDetail(job: JobSummary, detail: JobDetail | undefined): string {
  const loading = pc.dim("…");
  const agent = detail ? agentLabel(detail) : loading;

  return formatFields([
    ["branch", detail ? branchLabel(detail) : loading],
    ["pr", job.prUrl ?? "-"],
    ...(job.prTitle ? [["title", job.prTitle] as const] : []),
    ["runner", `${RUNNER_LABELS[job.runner]} / ${agent}`],
    ["deps", job.dependsOn.join(", ") || "-"],
    ...(job.threadId ? [["thread", job.threadId] as const] : []),
    ...(job.threadLink ? [["threadLink", job.threadLink] as const] : []),
    ["worktree", detail?.worktree ?? loading],
  ]);
}
