import { Command } from "commander";
import pc from "picocolors";
import { resolveJob } from "../lib/job-picker.ts";
import { spin, state } from "../lib/ui.ts";

export function ackCommand(): Command {
  return new Command("ack")
    .description("mark a job done after its agent asked for a decision and its PR needs no changes")
    .argument("[id]")
    .addHelpText(
      "after",
      `
Only works when the PR is open, the agent is idle, and everything is committed and
pushed. It never pushes, approves, or merges. To ask for changes, reply in the
session instead (openmill open <id>).`,
    )
    .action(async (id: string | undefined) => {
      const resolved = await resolveJob(id, "ack");

      if (!resolved) {
        return;
      }

      const { client, job } = resolved;
      const result = await spin(`checking ${job.id}`, () => client.jobs.ack(job.id, job.repo));

      console.log(`${pc.bold(job.id)} is ${state(result.state)}`);
    });
}
