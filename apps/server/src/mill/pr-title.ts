import { cleanPrTitle, prLabel } from "@openmill/core";
import { getJob, setPrTitle, type Job } from "@openmill/db";
import { runnerFor } from "../runner/types.ts";
import type { MillContext } from "./context.ts";

// Takes the job as it was before its PR was looked up, so a new PR with the same title counts as a
// change too.
export function savePrTitle(ctx: MillContext, before: Job, title: string): void {
  const { key, id } = before;
  const job = getJob(ctx.db, key);
  const prTitle = cleanPrTitle(title);

  if (!job || prLabel(before) === prLabel({ prUrl: job.prUrl, prTitle })) {
    return;
  }

  setPrTitle(ctx.db, key, prTitle);
  ctx.emitChange();

  void renameSession(ctx, key).catch((error: unknown) =>
    ctx.log(`renaming the session of ${id} after its PR failed: ${String(error)}`),
  );
}

async function renameSession(ctx: MillContext, key: number): Promise<void> {
  // A launch that was already running may be opening a session under the old name.
  await Promise.allSettled([...ctx.launches].filter((launch) => launch.jobKey === key));

  const job = getJob(ctx.db, key);
  const label = job && prLabel(job);

  if (job?.threadId && label) {
    await runnerFor(ctx.runners, job).rename?.(job.threadId, label);
  }
}
