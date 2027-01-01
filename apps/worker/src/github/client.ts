import { homedir } from "node:os";
import { z } from "zod";
import { errorDetail, exec } from "../sys/exec.ts";
import { pickDiscoveredPr, type DiscoveredPr, type ListedPr } from "./discover.ts";

const viewedPrSchema = z.object({
  url: z.string(),
  title: z.string(),
  number: z.number(),
  state: z.enum(["OPEN", "CLOSED", "MERGED"]),
  isDraft: z.boolean(),
  headRefName: z.string(),
  baseRefName: z.string(),
  headRefOid: z.string(),
  isCrossRepository: z.boolean(),
});

export type ViewedPr = z.infer<typeof viewedPrSchema>;

const VIEW_PR_FIELDS =
  "url,title,number,state,isDraft,headRefName,baseRefName,headRefOid,isCrossRepository";

export interface GitHub {
  findPr(repo: string, branch: string, since: Date): Promise<DiscoveredPr | undefined>;
  viewPr(repo: string, ref: string): Promise<ViewedPr>;
  findOpenPr(repo: string, branch: string): Promise<ViewedPr | undefined>;
  graphql(
    repo: string,
    host: string,
    query: string,
    variables: Record<string, string | number>,
  ): Promise<unknown>;
  graphqlResetAt(repo: string, host: string): Promise<Date>;
  editPrBase(repo: string, prUrl: string, base: string): Promise<void>;
  token(host: string): Promise<string>;
}

export const ghCli: GitHub = {
  async findPr(repo, branch, since) {
    const stdout = await exec(
      "gh",
      [
        "pr",
        "list",
        "--head",
        branch,
        "--state",
        "all",
        "--json",
        "url,title,state,isDraft,headRefOid,baseRefName,isCrossRepository,updatedAt",
      ],
      repo,
    );

    return pickDiscoveredPr(JSON.parse(stdout) as ListedPr[], since);
  },

  async viewPr(repo, ref) {
    const stdout = await exec("gh", ["pr", "view", ref, "--json", VIEW_PR_FIELDS], repo);

    return viewedPrSchema.parse(JSON.parse(stdout) as unknown);
  },

  async findOpenPr(repo, branch) {
    const stdout = await exec(
      "gh",
      ["pr", "list", "--head", branch, "--state", "open", "--json", VIEW_PR_FIELDS],
      repo,
    );
    const prs = z.array(viewedPrSchema).parse(JSON.parse(stdout) as unknown);

    return prs.find((pr) => !pr.isCrossRepository) ?? prs[0];
  },

  async graphql(repo, host, query, variables) {
    const args = ["api", "graphql", "--hostname", host, "-f", `query=${query}`];

    for (const [key, value] of Object.entries(variables)) {
      args.push(typeof value === "number" ? "-F" : "-f", `${key}=${value}`);
    }

    try {
      return JSON.parse(await exec("gh", args, repo));
    } catch (error) {
      // The default message repeats the whole query, which buries the reason in the log.
      throw new Error(`gh api graphql failed: ${errorDetail(error)}`, { cause: error });
    }
  },

  async graphqlResetAt(repo, host) {
    const stdout = await exec(
      "gh",
      ["api", "rate_limit", "--hostname", host, "--jq", ".resources.graphql.reset"],
      repo,
    );

    return new Date(Number(stdout.trim()) * 1000);
  },

  async editPrBase(repo, prUrl, base) {
    await exec("gh", ["pr", "edit", prUrl, "--base", base], repo);
  },

  async token(host) {
    return (await exec("gh", ["auth", "token", "--hostname", host], homedir())).trim();
  },
};
