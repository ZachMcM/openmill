import { Command } from "commander";
import pc from "picocolors";
import { connect } from "../lib/connect.ts";
import { state } from "../lib/ui.ts";

export function needsInputCommand(): Command {
  return new Command("needs-input")
    .description("ask the user for a decision from inside a job's worktree (for agents)")
    .argument("<reason>", "the question or decision the user needs to answer")
    .addHelpText(
      "after",
      `
Finds the job by the worktree the command runs in, so it takes no job ID. The job
moves to needs_input and the user gets a notification. End the turn after running
it. The job waits, even with an open PR, until the user replies in the session or
runs openmill ack. Repeating the same reason doesn't notify again.`,
    )
    .action(async (raw: string) => {
      const reason = raw.trim();

      if (reason === "") {
        throw new Error("the reason must not be empty");
      }

      const client = await connect();
      const job = await client.jobs.needsInput({ path: process.cwd(), reason });
      const pr = job.prUrl ? pc.dim(` (${job.prUrl})`) : "";

      console.log(`${pc.bold(job.id)} is ${state(job.state)}: ${job.reason}${pr}`);
    });
}
