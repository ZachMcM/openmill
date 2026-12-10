import { resolve } from "node:path";
import {
  JOB_STATES,
  parseSince,
  type JobList,
  type JobListQuery,
  type JobState,
} from "@openmill/core";
import type { Command } from "commander";
import pc from "picocolors";
import { fitLastColumn, table } from "./output.ts";
import { age, state } from "./ui.ts";

const HEADER = ["ID", "STATE", "UPDATED", "THREAD", "PR", "REASON"];

export interface ListOptions {
  since?: string;
  state?: JobState[];
  repo?: string;
  all?: boolean;
}

export interface ListFlags {
  since?: string;
  state?: string[];
  repo?: string;
  all?: boolean;
}

function jobStateArg(value: string): JobState {
  if (!JOB_STATES.includes(value as JobState)) {
    throw new Error(`unknown state "${value}" (expected one of: ${JOB_STATES.join(", ")})`);
  }

  return value as JobState;
}

export function addListOptions(command: Command): Command {
  return command
    .option("--since <when>", "only jobs updated since a duration like 3d or a date")
    .option("--state <states...>", "only jobs in these states, comma-separated or repeated")
    .option("--repo <path>", "only jobs in the repo at this path")
    .option("-a, --all", "include merged, cancelled, and closed jobs");
}

export function listOptions(flags: ListFlags): ListOptions {
  return {
    ...flags,
    state: flags.state?.flatMap((value) => value.split(",")).map(jobStateArg),
  };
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
              state(job.state),
              age(job.updatedAt),
              pc.dim(job.threadId ?? ""),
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
