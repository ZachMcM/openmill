import { basename } from "node:path";
import * as p from "@clack/prompts";
import { REQUEUEABLE_STATES, canTransition, type JobState } from "@openmill/core";
import type { JobSummary } from "@openmill/server";
import type { Client } from "@openmill/server/client";
import pc from "picocolors";
import { connect } from "./connect.ts";
import { listQuery, type ListOptions } from "./jobs.ts";
import { unwrap } from "./output.ts";
import { age, answer, isInteractive, state } from "./ui.ts";

type PickCommand = "show" | "open" | "cancel" | "requeue";

interface JobRef {
  id: string;
  repo: string;
  state?: string;
}

function isOpenableJob(job: JobSummary): boolean {
  return job.threadId !== null;
}

function isCancellableJob(job: JobSummary): boolean {
  return canTransition(job.state as JobState, "cancelled");
}

function isRequeueableJob(job: JobSummary): boolean {
  return (
    REQUEUEABLE_STATES.includes(job.state as JobState) &&
    (job.state !== "needs_input" || job.prUrl !== null)
  );
}

const EMPTY_MESSAGES: Record<PickCommand, string> = {
  show: "no jobs to show",
  open: "no jobs have a T3 Code thread",
  cancel: "no jobs can be cancelled",
  requeue: "no jobs can be requeued",
};

async function listJobs(client: Client, options: ListOptions): Promise<JobSummary[]> {
  const { jobs } = await unwrap(client.jobs.$get({ query: listQuery(options) }));

  return jobs;
}

async function candidates(client: Client, command: PickCommand): Promise<JobSummary[]> {
  switch (command) {
    case "show":
      return (await listJobs(client, { all: true })).toSorted((a, b) => b.updatedAt - a.updatedAt);
    case "open": {
      const active = (await listJobs(client, {})).filter(isOpenableJob);

      return active.length > 0
        ? active
        : (await listJobs(client, { all: true })).filter(isOpenableJob);
    }
    case "cancel":
      return (await listJobs(client, {})).filter(isCancellableJob);
    case "requeue":
      return (await listJobs(client, {})).filter(isRequeueableJob);
  }
}

function option(job: JobSummary, multiRepo: boolean) {
  const detail = job.reason ?? job.prUrl ?? undefined;
  const hint = multiRepo ? [basename(job.repo), detail].filter(Boolean).join(": ") : detail;

  return {
    value: job,
    label: `${pc.bold(job.id)}  ${state(job.state)}  ${pc.dim(age(job.updatedAt))}`,
    hint,
  };
}

async function pickJob(client: Client, command: PickCommand): Promise<JobSummary | undefined> {
  const jobs = await candidates(client, command);

  if (jobs.length === 0) {
    p.log.info(EMPTY_MESSAGES[command]);

    return undefined;
  }

  const multiRepo = new Set(jobs.map((job) => job.repo)).size > 1;

  return answer(
    await p.select({
      message: `Which job do you want to ${command}?`,
      options: jobs.map((job) => option(job, multiRepo)),
    }),
  );
}

interface ResolvedJob {
  client: Client;
  job: JobRef;
}

export async function resolveJob(
  id: string | undefined,
  command: PickCommand,
): Promise<ResolvedJob | undefined> {
  if (id === undefined && !isInteractive()) {
    throw new Error("missing required argument 'id'");
  }

  const client = await connect();
  const job = id === undefined ? await pickJob(client, command) : { id, repo: process.cwd() };

  return job && { client, job };
}
