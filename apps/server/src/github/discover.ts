import type { PrState } from "@openmill/core";

export interface ListedPr {
  url: string;
  state: PrState;
  isDraft: boolean;
  headRefOid?: string;
  updatedAt: string;
}

export interface DiscoveredPr {
  url: string;
  state: PrState;
  headSha?: string;
}

const newestFirst = (a: ListedPr, b: ListedPr) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt);

// A closed PR from before the job existed belongs to an earlier use of the branch name.
export function pickDiscoveredPr(prs: ListedPr[], since: Date): DiscoveredPr | undefined {
  const open = prs
    .filter((pr) => pr.state === "OPEN")
    .toSorted((a, b) => Number(b.isDraft) - Number(a.isDraft) || newestFirst(a, b));
  const merged = prs.filter((pr) => pr.state === "MERGED").toSorted(newestFirst);
  const closed = prs
    .filter((pr) => pr.state === "CLOSED" && Date.parse(pr.updatedAt) >= since.getTime())
    .toSorted(newestFirst);
  const pr = open[0] ?? merged[0] ?? closed[0];

  return pr && { url: pr.url, state: pr.state, headSha: pr.headRefOid };
}
