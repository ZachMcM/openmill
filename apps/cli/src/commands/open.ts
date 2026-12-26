import { Command } from "commander";
import { resolveJob } from "../lib/job-picker.ts";
import { spin } from "../lib/ui.ts";

export function openCommand(): Command {
  return new Command("open")
    .description("open a job's agent thread")
    .argument("[id]")
    .action(async (id: string | undefined) => {
      const resolved = await resolveJob(id, "open");

      if (!resolved) {
        return;
      }

      const { client, job } = resolved;

      const { hint } = await spin(`opening ${job.id}`, () => client.jobs.open(job.id, job.repo));

      if (hint) {
        console.log(`${job.id} is in ${hint}`);
      }
    });
}
