import * as p from "@clack/prompts";
import { Command } from "commander";
import pc from "picocolors";
import { resolveJob } from "../lib/job-picker.ts";
import { CANCEL_WARNINGS, cancelNote } from "../lib/jobs.ts";
import { answer, state } from "../lib/ui.ts";

export function cancelCommand(): Command {
  return new Command("cancel")
    .description("cancel a job")
    .argument("[id]")
    .action(async (id: string | undefined) => {
      const resolved = await resolveJob(id, "cancel");

      if (!resolved) {
        return;
      }

      const { client, job } = resolved;

      if (job.state === "running") {
        const ok = answer(
          await p.confirm({
            message: `${job.id} is running. ${CANCEL_WARNINGS[job.runner]} Cancel it?`,
            initialValue: false,
          }),
        );

        if (!ok) {
          p.cancel("Cancelled");

          return;
        }
      }

      const result = await client.jobs.cancel(job.id, job.repo);

      console.log(`${pc.bold(job.id)} is ${state(result.state)}`);

      const note = cancelNote(job.id, result);

      if (note) {
        console.log(pc.dim(note));
      }
    });
}
