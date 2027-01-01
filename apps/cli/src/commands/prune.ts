import { resolve } from "node:path";
import { FINISHED_STATES, parseSince, type JobState, type PruneResult } from "@openmill/core";
import { Command } from "commander";
import pc from "picocolors";
import { connect } from "../lib/connect.ts";
import { state } from "../lib/ui.ts";

interface PruneFlags {
  olderThan?: string;
  state?: string[];
  repo?: string;
  dryRun?: boolean;
}

export function pruneCommand(): Command {
  return new Command("prune")
    .description(
      "delete finished jobs and remove closed or cancelled jobs' worktrees and branches when nothing would be lost",
    )
    .option("--older-than <when>", "only jobs last updated before a duration like 3d or a date")
    .option(
      "--state <states...>",
      `only jobs in these states (${FINISHED_STATES.join(", ")}), comma-separated or repeated`,
    )
    .option("--repo <path>", "only jobs in the repo at this path")
    .option("--dry-run", "list the jobs prune would delete without deleting them")
    .action(async (flags: PruneFlags) => {
      const client = await connect();
      const result = await client.jobs.prune({
        states: flags.state?.flatMap((value) => value.split(",")).map(finishedState),
        before: flags.olderThan === undefined ? undefined : olderThan(flags.olderThan),
        repo: flags.repo === undefined ? undefined : resolve(flags.repo),
        dryRun: flags.dryRun ?? false,
      });

      console.log(formatPrune(result, flags.dryRun ?? false));
    });
}

function finishedState(value: string): JobState {
  if (!FINISHED_STATES.includes(value as JobState)) {
    throw new Error(`can't prune "${value}" jobs (expected one of: ${FINISHED_STATES.join(", ")})`);
  }

  return value as JobState;
}

function olderThan(value: string): string {
  try {
    return parseSince(value, new Date()).toISOString();
  } catch {
    throw new Error(
      `invalid --older-than value "${value}" (use a duration like 3d or a date like 2026-11-01)`,
    );
  }
}

function formatPrune(
  { pruned, pending, held, keptWorktrees }: PruneResult,
  dryRun: boolean,
): string {
  const count = `${pruned.length} ${pruned.length === 1 ? "job" : "jobs"}`;
  const lines = [
    pruned.length === 0
      ? pc.dim(pending.length === 0 ? "no jobs to prune" : "no jobs pruned yet")
      : dryRun
        ? `would prune ${count}:`
        : `pruned ${count}:`,
    ...pruned.map((job) => `  ${pc.bold(job.id)} ${state(job.state)}`),
  ];

  for (const [worker, jobs] of Map.groupBy(pending, (job) => job.worker)) {
    const ids = jobs.map((job) => job.id).join(", ");

    lines.push(`queued for ${worker}, which removes their worktrees when it's online: ${ids}`);
  }

  for (const job of held) {
    const verb = job.dependents.length === 1 ? "depends" : "depend";

    lines.push(pc.dim(`kept ${job.id}: ${job.dependents.join(", ")} still ${verb} on it`));
  }

  for (const kept of keptWorktrees) {
    lines.push(pc.yellow(`kept the worktree of ${kept.id} at ${kept.worktree}: ${kept.reason}`));
  }

  return lines.join("\n");
}
