import { Command } from "commander";
import pc from "picocolors";
import { connect } from "../lib/connect.ts";

export function needsInputCommand(): Command {
  return new Command("needs-input")
    .description("for a job's agent: ask the user for a decision when this turn ends")
    .argument("<reason>", "the decision the user needs to make, in a sentence")
    .action(async (reason: string) => {
      const client = await connect();
      const { id } = await client.jobs.needsInput({ cwd: process.cwd(), reason });

      console.log(
        `${pc.bold(id)} will ask for input when this turn ends. Explain the decision in this session, then stop.`,
      );
    });
}
