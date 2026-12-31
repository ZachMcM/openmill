import { resolve } from "node:path";
import {
  JOB_STATES,
  REQUEUEABLE_STATES,
  canTransition,
  isJobRow,
  jobTree,
  parsePrUrl,
  parseSince,
  type CancelResult,
  type JobDetail,
  type JobList,
  type JobListQuery,
  type JobRow,
  type JobState,
  type JobSummary,
  type TreeRow,
} from "@openmill/core";
import type { Command } from "commander";
import pc from "picocolors";
import stringWidth from "string-width";
import { columnWidths, fitLastColumn, hyperlink, spareWidth, table, truncate } from "./output.ts";
import { age, state } from "./ui.ts";

const HEADER = ["JOB", "STATE", "PR", "UPDATED", "REASON"];
const HEADER_WITH_WORKER = ["JOB", "STATE", "WORKER", "PR", "UPDATED", "REASON"];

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
  selected?: JobSummary;
  window?: { start: number; end: number };
  showWorker?: boolean;
}

export function workerLabel(job: Pick<JobSummary, "workerName" | "workerId">): string {
  return job.workerName ?? job.workerId ?? "-";
}

export function isCancellableJob(job: JobSummary): boolean {
  return canTransition(job.state as JobState, "cancelled");
}

export const CANCEL_WARNING = "openmill stops its agent.";

export function cancelNote(id: string, result: CancelResult): string | undefined {
  if (result.interrupted) {
    return "the agent was stopped";
  }

  return result.stillRunning
    ? `its agent is still running because openmill couldn't interrupt it; stop it in its session (openmill show ${id})`
    : undefined;
}

// Running a job again with other settings doesn't need its PR, unlike returning it to done.
export function canChangeSettings(job: JobSummary): boolean {
  return REQUEUEABLE_STATES.includes(job.state as JobState);
}

export function isRequeueableJob(job: JobSummary): boolean {
  return (
    canChangeSettings(job) &&
    (job.state !== "needs_input" || job.prUrl !== null || job.threadId !== null)
  );
}

export function branchLabel({ branch, prBaseBranch }: JobDetail): string {
  return `${branch}${prBaseBranch ? ` -> ${prBaseBranch}` : ""}`;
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

function prCell(prUrl: string | null): string {
  if (prUrl === null) {
    return "";
  }

  const number = parsePrUrl(prUrl)?.number;
  const text = number ? `#${number}` : prUrl;

  return process.stdout.isTTY ? hyperlink(text, prUrl) : text;
}

// Titles only get the room every other column leaves, so they shorten before anything else does.
function addTitles(
  header: string[],
  jobs: JobRow[],
  cells: string[][],
  reserved: number,
): string[][] {
  const prColumn = header.indexOf("PR");
  const numberWidth = columnWidths(header, cells)[prColumn] ?? 0;
  const prWidth = numberWidth + Math.max(0, spareWidth(header, cells, reserved));

  return cells.map((row, index) => {
    const number = row[prColumn] ?? "";
    const title = jobs[index]?.job.prTitle;
    const room = prWidth - stringWidth(number) - 1;

    return title && room > 1 ? row.with(prColumn, `${number} ${truncate(title, room)}`) : row;
  });
}

function shouldShowWorker(jobs: readonly JobSummary[], force = false): boolean {
  if (force) {
    return true;
  }

  const workers = new Set(
    jobs.map((job) => job.workerId).filter((id): id is string => id !== null),
  );

  return workers.size > 1;
}

function jobCell({ job, prefix, hiddenParent }: JobRow, selected: boolean): string {
  const id = selected ? pc.cyan(pc.bold(job.id)) : pc.bold(job.id);

  return `${pc.dim(prefix)}${id}${hiddenParent === null ? "" : pc.dim(` ← ${hiddenParent}`)}`;
}

function formatTable(
  rows: readonly TreeRow[],
  { selected, window, showWorker }: FormatJobsOptions,
): string {
  const jobs = rows.filter(isJobRow);
  const withWorker = shouldShowWorker(
    jobs.map((row) => row.job),
    showWorker,
  );
  const header = withWorker ? HEADER_WITH_WORKER : HEADER;
  const cells = jobs.map((row) => [
    jobCell(row, row.job === selected),
    state(row.job.state),
    ...(withWorker ? [workerLabel(row.job)] : []),
    prCell(row.job.prUrl),
    age(row.job.updatedAt),
    (row.job.reason ?? "").replace(/\s+/g, " ").trim(),
  ]);
  // Two for the marker, and one kept free because watch clears from the cursor after each row.
  const reserved = selected ? 3 : 0;
  const [headerLine = "", ...jobLines] = table(
    header,
    fitLastColumn(header, addTitles(header, jobs, cells, reserved), reserved),
  ).split("\n");
  const lines: string[] = [];

  for (const row of rows) {
    const line = isJobRow(row) ? (jobLines.shift() ?? "") : pc.dim(row.label);
    const marker = isJobRow(row) && row.job === selected ? pc.cyan("❯") : " ";

    lines.push(selected ? `${marker} ${line}` : line);
  }

  return [
    selected ? `  ${headerLine}` : headerLine,
    ...lines.slice(window?.start, window?.end),
  ].join("\n");
}

export function formatJobs({ jobs, hidden }: JobList, options: FormatJobsOptions = {}): string {
  const rows = jobTree(jobs);
  const { window } = options;
  const lines = [jobs.length === 0 ? pc.dim("no matching jobs") : formatTable(rows, options)];

  if (window && (window.start > 0 || window.end < rows.length)) {
    const above = rows.slice(0, window.start).filter(isJobRow).length;
    const shown = rows.slice(window.start, window.end).filter(isJobRow).length;

    lines.push(pc.dim(`showing ${above + 1}-${above + shown} of ${jobs.length}`));
  }

  if (hidden > 0) {
    lines.push(pc.dim(`${hidden} finished ${hidden === 1 ? "job" : "jobs"} hidden (use --all)`));
  }

  return lines.join("\n");
}
