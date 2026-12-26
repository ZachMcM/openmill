import { Command } from "commander";
import { resolveJob } from "../lib/job-picker.ts";

export function openCommand(): Command {
  return new Command("open")
    .description("open a job's T3 Code thread")
    .argument("[id]")
    .action(async (id: string | undefined) => {
      const resolved = await resolveJob(id, "open");

      if (!resolved) {
        return;
      }

      const { client, job } = resolved;

      const { hint } = await client.jobs.open(job.id, job.repo);

      if (hint) {
        console.log(`${job.id} is in ${hint}`);
      }
    });
}
