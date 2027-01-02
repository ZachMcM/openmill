import { basename, resolve } from "node:path";
import * as p from "@clack/prompts";
import { attachHint, type JobQuery, type JobSummary } from "@openmill/core";
import type { Client } from "@openmill/worker/client";
import pc from "picocolors";
import { connect } from "./connect.ts";
import { isCancellableJob, isRequeueableJob, listQuery, type ListOptions } from "./jobs.ts";
import { age, answer, isInteractive, state } from "./ui.ts";

type PickCommand = "show" | "cancel" | "requeue" | "hand off" | "attach to";

type JobRef =
  | (JobSummary & { selector: JobQuery })
  | { id: string; selector: JobQuery; state?: undefined };

const EMPTY_MESSAGES: Record<PickCommand, string> = {
  show: "no jobs to show",
  cancel: "no jobs can be cancelled",
  requeue: "no jobs can be requeued",
  "hand off": "no jobs can be handed off",
  "attach to": "no jobs have a session to attach to",
};

async function listJobs(client: Client, options: ListOptions): Promise<JobSummary[]> {
  const { jobs } = await client.jobs.list(listQuery(options));

  return jobs;
}

async function candidates(
  client: Client,
  command: PickCommand,
  repo?: string,
): Promise<JobSummary[]> {
  switch (command) {
    case "show":
      return (await listJobs(client, { repo, all: true })).toSorted(
        (a, b) => b.updatedAt - a.updatedAt,
      );
    case "cancel":
      return (await listJobs(client, { repo })).filter(isCancellableJob);
    case "requeue":
    case "hand off":
      return (await listJobs(client, { repo })).filter(isRequeueableJob);
    case "attach to":
      return (await listJobs(client, { repo })).filter((job) => attachHint(job) !== null);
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

async function pickJob(
  client: Client,
  command: PickCommand,
  repo?: string,
): Promise<JobSummary | undefined> {
  const jobs = await candidates(client, command, repo);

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
  // Where to look for the job. By default, an ID is looked up from the current directory and the
  // picker lists every repo.
  repo?: string,
): Promise<ResolvedJob | undefined> {
  if (id === undefined && !isInteractive()) {
    throw new Error("missing required argument 'id'");
  }

  const client = await connect();
  const picked = id === undefined ? await pickJob(client, command, repo) : undefined;
  const job: JobRef | undefined =
    id === undefined
      ? picked && { ...picked, selector: { repoId: picked.repoId } }
      : { id, selector: { repo: resolve(repo ?? ".") } };

  return job && { client, job };
}
