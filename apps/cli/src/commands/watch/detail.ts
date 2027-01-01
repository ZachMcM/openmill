import { RUNNER_LABELS, type JobDetail, type JobSummary } from "@openmill/core";
import pc from "picocolors";
import { branchLabel, workerLabel } from "../../lib/jobs.ts";
import { formatFields } from "../../lib/output.ts";
import { settingsLabel } from "../../lib/settings.ts";

// The summary fills in what it can while the detail loads, so the panel keeps its height.
export function formatDetail(job: JobSummary, detail: JobDetail | undefined): string {
  const loading = pc.dim("…");

  return formatFields([
    ["branch", detail ? branchLabel(detail) : loading],
    ["pr", job.prUrl ?? "-"],
    ...(job.prTitle ? [["title", job.prTitle] as const] : []),
    ["worker", workerLabel(job)],
    ["runner", detail ? settingsLabel(detail) : `${RUNNER_LABELS[job.runner]} / ${loading}`],
    ["deps", job.dependsOn.join(", ") || "-"],
    ...(job.sessionLabel || job.threadId ? [["session", job.sessionLabel ?? "-"] as const] : []),
    ...(job.threadId ? [["thread", job.threadId] as const] : []),
    ...(job.threadLink ? [["threadLink", job.threadLink] as const] : []),
    ["worktree", detail?.worktree ?? loading],
  ]);
}
