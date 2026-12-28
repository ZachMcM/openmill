import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  formatBatchJobError,
  parseBatchJson,
  type AddBatchRequest,
  type AddRequest,
} from "@openmill/core";
import pc from "picocolors";
import { warnUnusableAgents } from "../../lib/agent-warnings.ts";
import { connect } from "../../lib/connect.ts";
import { readStdin } from "../../lib/system.ts";
import { resolveFileTarget } from "../../lib/target.ts";
import { spin } from "../../lib/ui.ts";
import type { AddOptions } from "./prompts.ts";

async function readBatchSource(source: string, cwd: string): Promise<string> {
  if (source === "-") {
    return readStdin();
  }

  const absPath = resolve(cwd, source);

  try {
    return await readFile(absPath, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;

    if (code === "ENOENT") {
      throw new Error(`batch file not found: ${absPath}`, { cause: error });
    }

    if (code === "EISDIR") {
      throw new Error(`batch path is a directory, not a file: ${absPath}`, { cause: error });
    }

    throw error;
  }
}

async function loadBatchRequest(
  source: string,
  options: AddOptions,
  cwd: string,
): Promise<AddBatchRequest> {
  const raw = await readBatchSource(source, cwd);
  const parsed = parseBatchJson(raw, {
    defaults: {
      repo: options.repo,
      base: options.base,
      runner: options.runner,
      provider: options.provider,
      model: options.model,
      effort: options.effort,
      force: options.force,
    },
    resolveRepo: (repo) => (repo === undefined ? cwd : resolve(cwd, repo)),
  });

  if (!parsed.ok) {
    throw new Error(parsed.error);
  }

  const jobs: AddRequest[] = parsed.value.map((job) => {
    let target = job.target;

    if (target.kind === "file") {
      try {
        target = resolveFileTarget(target.path, cwd);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);

        throw new Error(formatBatchJobError(job.index, job.id, message), { cause: error });
      }
    }

    return {
      repo: job.repo ?? cwd,
      id: job.id,
      idSource: job.idSource,
      target,
      dependsOn: job.dependsOn,
      interactive: job.interactive,
      base: job.base,
      runner: job.runner,
      provider: job.provider,
      model: job.model,
      effort: job.effort,
      force: job.force,
    };
  });

  return { jobs, rexBlock: process.env.REX_BLOCK };
}

export async function addBatchFromInput(source: string, options: AddOptions): Promise<void> {
  const batch = await loadBatchRequest(source, options, process.cwd());
  const client = await connect();
  const count = `${batch.jobs.length} ${batch.jobs.length === 1 ? "job" : "jobs"}`;
  const result = await spin(`queuing ${count}`, () => client.jobs.addBatch(batch));

  for (const job of result.jobs) {
    const deps =
      job.dependsOn.length > 0 ? ` ${pc.dim(`(deps: ${job.dependsOn.join(", ")})`)}` : "";

    console.log(`${pc.green(job.action)} ${pc.bold(job.id)}${deps}`);
  }

  await warnUnusableAgents(
    result.jobs.map(({ runner, provider }) => ({ runner, agent: provider })),
  );
}
