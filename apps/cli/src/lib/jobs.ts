import { resolve } from "node:path";
import {
  JOB_STATES,
  REQUEUEABLE_STATES,
  RUNNER_LABELS,
  canTransition,
  parseSince,
  type CancelResult,
  type JobList,
  type JobListQuery,
  type JobState,
  type JobSummary,
  type RunnerName,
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

export interface FormatJobsOptions {
  selectedIndex?: number;
  window?: { start: number; end: number };
}

export function isOpenableJob(job: JobSummary): boolean {
  return job.threadId !== null || job.threadLink !== null;
}

export function isCancellableJob(job: JobSummary): boolean {
  return canTransition(job.state as JobState, "cancelled");
}

export const CANCEL_WARNINGS: Record<RunnerName, string> = {
  t3: "openmill stops tracking it but can't interrupt its T3 Code turn.",
  rex: "openmill stops its agent and leaves its Rex tab open.",
};

export function cancelNote(id: string, result: CancelResult): string | undefined {
  if (result.interrupted) {
    return `the agent was stopped; its ${RUNNER_LABELS[result.runner]} tab is still open`;
  }

  if (!result.stillRunning) {
    return undefined;
  }

  return result.runner === "t3"
    ? `its T3 Code turn is still running because the t3 CLI can't interrupt it; stop it in T3 Code: ${result.threadLink ?? result.threadId}`
    : `its agent is still running because openmill couldn't interrupt it; stop it in its Rex tab: openmill open ${id}`;
}

export function isRequeueableJob(job: JobSummary): boolean {
  return (
    REQUEUEABLE_STATES.includes(job.state as JobState) &&
    (job.state !== "needs_input" || job.prUrl !== null)
  );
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

function formatTable(jobs: readonly JobSummary[], options: FormatJobsOptions): string {
  const { selectedIndex, window } = options;
  const start = window?.start ?? 0;
  const end = window?.end ?? jobs.length;
  const visibleJobs = jobs.slice(start, end);
  const selectable = selectedIndex !== undefined;
  const rows = fitLastColumn(
    HEADER,
    visibleJobs.map((job, offset) => {
      const selected = selectable && start + offset === selectedIndex;

      return [
        selected ? pc.cyan(pc.bold(job.id)) : pc.bold(job.id),
        state(job.state),
        age(job.updatedAt),
        pc.dim(job.threadId ?? ""),
        job.prUrl ?? "",
        job.reason ?? "",
      ];
    }),
    selectable ? 2 : 0,
  );
  const rendered = table(HEADER, rows);

  if (!selectable) {
    return rendered;
  }

  return rendered
    .split("\n")
    .map((line, index) => {
      if (index === 0) {
        return `  ${line}`;
      }

      const selected = start + index - 1 === selectedIndex;

      return `${selected ? pc.cyan("❯") : " "} ${line}`;
    })
    .join("\n");
}

export function formatJobs({ jobs, hidden }: JobList, options: FormatJobsOptions = {}): string {
  const lines = [jobs.length === 0 ? pc.dim("no matching jobs") : formatTable(jobs, options)];

  if (options.window && (options.window.start > 0 || options.window.end < jobs.length)) {
    lines.push(
      pc.dim(`showing ${options.window.start + 1}-${options.window.end} of ${jobs.length}`),
    );
  }

  if (hidden > 0) {
    lines.push(pc.dim(`${hidden} finished ${hidden === 1 ? "job" : "jobs"} hidden (use --all)`));
  }

  return lines.join("\n");
}
