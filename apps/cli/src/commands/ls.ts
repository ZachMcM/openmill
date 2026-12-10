import { Command } from "commander";
import { connect } from "../lib/connect.ts";
import { addListOptions, formatJobs, listOptions, listQuery, type ListFlags } from "../lib/jobs.ts";

export function lsCommand(): Command {
  return addListOptions(new Command("ls").description("list jobs")).action(
    async (flags: ListFlags) => {
      const query = listQuery(listOptions(flags));

      console.log(formatJobs(await (await connect()).jobs.list(query)));
    },
  );
}
