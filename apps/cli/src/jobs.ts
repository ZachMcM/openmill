import { resolve } from "node:path";
import { parseSince, type JobState } from "@openmill/core";
import type { JobList, JobListQuery } from "@openmill/server/client";
import pc from "picocolors";
import { fitLastColumn, table } from "./output.ts";
import { age, jobState } from "./ui.ts";

const HEADER = ["ID", "STATE", "UPDATED", "SESSION", "PR", "REASON"];

export interface ListOptions {
  since?: string;
  state?: JobState[];
  repo?: string;
  all?: boolean;
}

export function listQuery(options: ListOptions): JobListQuery {
  return {
    since:
      options.since === undefined ? undefined : parseSince(options.since, new Date()).toISOString(),
    state: options.state,
    repo: options.repo === undefined ? undefined : resolve(options.repo),
    all: options.all ? "true" : undefined,
  };
}

export function formatJobs({ jobs, hidden }: JobList): string {
  const lines = [
    jobs.length === 0
      ? pc.dim("no matching jobs")
      : table(
          HEADER,
          fitLastColumn(
            HEADER,
            jobs.map((job) => [
              pc.bold(job.id),
              jobState(job),
              age(job.updatedAt),
              pc.dim(job.sessionId ?? ""),
              job.prUrl ?? "",
              job.reason ?? "",
            ]),
          ),
        ),
  ];

  if (hidden > 0) {
    lines.push(pc.dim(`${hidden} finished ${hidden === 1 ? "job" : "jobs"} hidden (use --all)`));
  }

  return lines.join("\n");
}
