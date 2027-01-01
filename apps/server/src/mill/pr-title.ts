import { cleanPrTitle, prLabel, type StateJob } from "@openmill/core";
import { runnerFor } from "../runner/types.ts";
import type { MillDeps } from "./context.ts";

// Takes the job as it was before its PR was looked up, so a new PR with the same title counts as a
// change too.
export async function savePrTitle(ctx: MillDeps, before: StateJob, title: string): Promise<void> {
  const { key, id } = before;
  const job = ctx.state.getJob(key);
  const prTitle = cleanPrTitle(title);

  if (!job || prLabel(before) === prLabel({ prUrl: job.prUrl, prTitle })) {
    return;
  }

  if (job.prTitle !== prTitle) {
    await ctx.state.patchJob(key, { prTitle });
  }

  void renameSession(ctx, key).catch((error: unknown) =>
    ctx.log(`renaming the session of ${id} after its PR failed: ${String(error)}`),
  );
}

async function renameSession(ctx: MillDeps, key: number): Promise<void> {
  // A launch that was already running may be opening a session under the old name.
  await ctx.launches.waitFor(key);

  const job = ctx.state.getJob(key);
  const label = job && prLabel(job);

  if (job?.threadId && label) {
    const sessionLabel = await runnerFor(ctx.runners, job).rename?.(job.threadId, label);
    const latest = ctx.state.getJob(key);

    if (
      sessionLabel !== undefined &&
      latest?.threadId === job.threadId &&
      prLabel(latest) === label
    ) {
      await ctx.state.patchJob(key, { sessionLabel });
    }
  }
}
