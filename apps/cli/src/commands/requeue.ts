import { Command } from "commander";
import pc from "picocolors";
import { addAgentOptions, executionOptions, type ExecutionFlags } from "../lib/agent-option.ts";
import { resolveJob } from "../lib/job-picker.ts";
import { state } from "../lib/ui.ts";

const REQUEUE_HELP = `
Another agent, model, or effort:
  Any of these flags continues the unfinished run of a failed or needs_input job, and drops a
  question it was waiting on. The job keeps its worktree, branch, and PR.
  Another agent starts a new session and drops the job's model and effort. The same agent
  resumes its conversation. "default" clears a saved model or effort.`;

export function requeueCommand(): Command {
  const command = new Command("requeue")
    .description("resume a failed job, reopen a closed needs_input session, or retry follow-ups")
    .argument("[id]");

  return addAgentOptions(command, "the rest of the job")
    .addHelpText("after", REQUEUE_HELP)
    .action(async (id: string | undefined, flags: ExecutionFlags) => {
      const { agent, model, effort } = executionOptions(flags);
      const changesSettings = [agent, model, effort].some((value) => value !== undefined);
      const resolved = await resolveJob(
        id,
        changesSettings ? "requeue with other settings" : "requeue",
      );

      if (!resolved) {
        return;
      }

      const { client, job } = resolved;
      const result = await client.jobs.requeue(job.id, job.repo, { agent, model, effort });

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
