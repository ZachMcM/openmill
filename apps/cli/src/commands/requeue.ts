import { Command } from "commander";
import pc from "picocolors";
import { resolveJob } from "../lib/job-picker.ts";
import { state } from "../lib/ui.ts";

export function requeueCommand(): Command {
  return new Command("requeue")
    .description("resume a failed job, reopen a closed needs_input session, or retry follow-ups")
    .argument("[id]")
    .action(async (id: string | undefined) => {
      const resolved = await resolveJob(id, "requeue");

      if (!resolved) {
        return;
      }

      const { client, job } = resolved;
      const result = await client.jobs.requeue(job.id, job.selector);

      console.log(`${pc.bold(job.id)} is ${state(result.state)}`);

      if (result.reopened) {
        console.log(
          pc.dim(
            result.sessionLabel ? `session reopened in ${result.sessionLabel}` : "session reopened",
          ),
        );
      }
    });
}
