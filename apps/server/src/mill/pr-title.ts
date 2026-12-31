import { cleanPrTitle, prLabel } from "@openmill/core";
import { getJob, setPrTitle, setSessionLabel, type Job } from "@openmill/db";
import { runnerFor } from "../runner/types.ts";
import type { MillDeps } from "./context.ts";

// Takes the job as it was before its PR was looked up, so a new PR with the same title counts as a
// change too.
export function savePrTitle(ctx: MillDeps, before: Job, title: string): void {
  const { key, id } = before;
  const job = getJob(ctx.db, key);
  const prTitle = cleanPrTitle(title);

  if (!job || prLabel(before) === prLabel({ prUrl: job.prUrl, prTitle })) {
    return;
  }

  setPrTitle(ctx.db, key, prTitle);
  ctx.onChange();

  void renameSession(ctx, key).catch((error: unknown) =>
    ctx.log(`renaming the session of ${id} after its PR failed: ${String(error)}`),
  );
}

async function renameSession(ctx: MillDeps, key: number): Promise<void> {
  // A launch that was already running may be opening a session under the old name.
  await ctx.launches.waitFor(key);

  const job = getJob(ctx.db, key);
  const label = job && prLabel(job);

  if (job?.threadId && label) {
    const sessionLabel = await runnerFor(ctx.runners, job).rename?.(job.threadId, label);
    const latest = getJob(ctx.db, key);

    if (
      sessionLabel !== undefined &&
      latest?.threadId === job.threadId &&
      prLabel(latest) === label
    ) {
      setSessionLabel(ctx.db, key, sessionLabel);
      ctx.onChange();
    }
  }
}
