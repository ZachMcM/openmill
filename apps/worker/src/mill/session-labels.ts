import type { StateJob } from "@openmill/core";
import type { MillDeps } from "./context.ts";

export interface SessionLabelBackfill {
  // Saves the label of a session that started before openmill recorded labels.
  start(job: StateJob, threadId: string): void;
  drain(): Promise<void>;
}

export function createSessionLabelBackfill(ctx: MillDeps): SessionLabelBackfill {
  const tasks = new Set<Promise<void>>();

  return {
    start({ key, runner: runnerName }, threadId) {
      const runner = ctx.runners[runnerName];

      if (!runner?.describeSession) {
        return;
      }

      const task = runner
        .describeSession(threadId)
        .then(async (label) => {
          if (!label) {
            return;
          }

          const current = ctx.state.getJob(key);

          if (current?.threadId === threadId && current.sessionLabel === null) {
            await ctx.state.patchJob(key, { sessionLabel: label });
          }
        })
        .catch((error: unknown) =>
          ctx.log(`describing session ${threadId} failed: ${String(error)}`),
        )
        .finally(() => {
          tasks.delete(task);
        });

      tasks.add(task);
    },

    async drain() {
      await Promise.allSettled(tasks);
    },
  };
}
