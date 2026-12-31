import { LOCAL_SERVER, resolvePaths } from "@openmill/core";
import { readConfig } from "@openmill/server/config";
import { Command } from "commander";
import { connect } from "../lib/connect.ts";
import { addListOptions, formatJobs, listOptions, listQuery, type ListFlags } from "../lib/jobs.ts";

export function lsCommand(): Command {
  return addListOptions(new Command("ls").description("list jobs"))
    .option("--json", "print the jobs as JSON")
    .action(async ({ json, ...flags }: ListFlags & { json?: boolean }) => {
      const query = listQuery(listOptions(flags));
      const [result, config] = await Promise.all([
        (await connect()).jobs.list(query),
        readConfig(resolvePaths().config),
      ]);

      console.log(
        json
          ? JSON.stringify(result, null, 2)
          : formatJobs(result, { showWorker: config.activeServer !== LOCAL_SERVER }),
      );
    });
}
