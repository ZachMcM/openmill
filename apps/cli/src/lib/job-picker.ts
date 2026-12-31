import { basename } from "node:path";
import * as p from "@clack/prompts";
import type { JobSummary } from "@openmill/core";
import type { Client } from "@openmill/server/client";
import pc from "picocolors";
import { connect } from "./connect.ts";
import {
  canChangeSettings,
  isCancellableJob,
  isRequeueableJob,
  listQuery,
  type ListOptions,
} from "./jobs.ts";
import { age, answer, isInteractive, state } from "./ui.ts";

type PickCommand = "show" | "cancel" | "requeue" | "requeue with other settings";

type JobRef = JobSummary | { id: string; repo: string; state?: undefined };

const EMPTY_MESSAGES: Record<PickCommand, string> = {
  show: "no jobs to show",
  cancel: "no jobs can be cancelled",
  requeue: "no jobs can be requeued",
  "requeue with other settings": "no jobs can be requeued with other settings",
};

async function listJobs(client: Client, options: ListOptions): Promise<JobSummary[]> {
  const { jobs } = await client.jobs.list(listQuery(options));

  return jobs;
}

async function candidates(client: Client, command: PickCommand): Promise<JobSummary[]> {
  switch (command) {
    case "show":
      return (await listJobs(client, { all: true })).toSorted((a, b) => b.updatedAt - a.updatedAt);
    case "cancel":
      return (await listJobs(client, {})).filter(isCancellableJob);
    case "requeue":
      return (await listJobs(client, {})).filter(isRequeueableJob);
    case "requeue with other settings":
      return (await listJobs(client, {})).filter(canChangeSettings);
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

  const multiRepo = new Set(jobs.map((job) => job.repoId)).size > 1;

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
  const picked = id === undefined ? await pickJob(client, command) : undefined;
  const job: JobRef | undefined =
    id === undefined ? picked && { ...picked, repo: picked.repoId } : { id, repo: process.cwd() };

  return job && { client, job };
}
