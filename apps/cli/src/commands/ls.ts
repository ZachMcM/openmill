import { Command } from "commander";
import { connect } from "../lib/connect.ts";
import { addListOptions, formatJobs, listOptions, listQuery, type ListFlags } from "../lib/jobs.ts";

export function lsCommand(): Command {
  return addListOptions(new Command("ls").description("list jobs"))
    .option("--json", "print the jobs as JSON")
    .action(async ({ json, ...flags }: ListFlags & { json?: boolean }) => {
      const query = listQuery(listOptions(flags));
      const result = await (await connect()).jobs.list(query);

      console.log(json ? JSON.stringify(result, null, 2) : formatJobs(result));
    });
}
