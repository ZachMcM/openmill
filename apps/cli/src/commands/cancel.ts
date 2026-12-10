import * as p from "@clack/prompts";
import { Command } from "commander";
import pc from "picocolors";
import { resolveJob } from "../lib/job-picker.ts";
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
            message: `${job.id} is running. openmill stops tracking it but can't interrupt its T3 Code turn. Cancel it?`,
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

      if (result.stillRunning) {
        console.log(
          pc.dim(
            `its T3 Code turn is still running because the t3 CLI can't interrupt it; stop it in T3 Code: ${result.threadLink ?? result.threadId}`,
          ),
        );
      }
    });
}
