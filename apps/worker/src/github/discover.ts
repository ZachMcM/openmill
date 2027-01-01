import type { PrState } from "@openmill/core";

export interface ListedPr {
  url: string;
  title: string;
  state: PrState;
  isDraft: boolean;
  headRefOid?: string;
  baseRefName?: string;
  isCrossRepository: boolean;
  updatedAt: string;
}

export interface DiscoveredPr {
  url: string;
  title: string;
  state: PrState;
  headSha?: string;
  baseRefName?: string;
}

const newestFirst = (a: ListedPr, b: ListedPr) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt);

// A merged or closed PR from before the job existed belongs to an earlier use of the branch name.
export function pickDiscoveredPr(prs: ListedPr[], since: Date): DiscoveredPr | undefined {
  const open = prs
    .filter((pr) => pr.state === "OPEN")
    .toSorted(
      (a, b) =>
        Number(a.isCrossRepository) - Number(b.isCrossRepository) ||
        Number(b.isDraft) - Number(a.isDraft) ||
        newestFirst(a, b),
    );
  const ended = (state: PrState) =>
    prs
      .filter((pr) => pr.state === state && Date.parse(pr.updatedAt) >= since.getTime())
      .toSorted(newestFirst);
  const pr = open[0] ?? ended("MERGED")[0] ?? ended("CLOSED")[0];

  return (
    pr && {
      url: pr.url,
      title: pr.title,
      state: pr.state,
      headSha: pr.headRefOid,
      baseRefName: pr.baseRefName,
    }
  );
}
