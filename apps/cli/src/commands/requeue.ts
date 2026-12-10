import { Command } from "commander";
import pc from "picocolors";
import { resolveJob } from "../lib/job-picker.ts";
import { state } from "../lib/ui.ts";

export function requeueCommand(): Command {
  return new Command("requeue")
    .description(
      "resume a failed job's thread, approve an awaiting_push job's changes, or retry a needs_input job's follow-ups",
    )
    .argument("[id]")
    .action(async (id: string | undefined) => {
      const resolved = await resolveJob(id, "requeue");

      if (!resolved) {
        return;
      }

      const { client, job } = resolved;
      const result = await client.jobs.requeue(job.id, job.repo);

      console.log(`${pc.bold(job.id)} is ${state(result.state)}`);
    });
}
