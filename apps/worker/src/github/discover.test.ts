import { describe, expect, it } from "vitest";
import { pickDiscoveredPr, type ListedPr } from "./discover.ts";

function pr(number: number, overrides: Partial<ListedPr> = {}): ListedPr {
  return {
    url: `https://github.com/org/repo/pull/${number}`,
    title: `PR ${number}`,
    state: "OPEN",
    isDraft: false,
    headRefOid: `sha${number}`,
    isCrossRepository: false,
    updatedAt: "2026-12-01T00:00:00Z",
    ...overrides,
  };
}

const jobCreated = new Date("2026-12-05T00:00:00Z");

describe("pickDiscoveredPr", () => {
  it("returns nothing when the branch has no PRs", () => {
    expect(pickDiscoveredPr([], jobCreated)).toBeUndefined();
  });

  it("finds an open draft PR", () => {
    expect(pickDiscoveredPr([pr(1, { isDraft: true })], jobCreated)).toEqual({
      url: pr(1).url,
      title: "PR 1",
      state: "OPEN",
      headSha: "sha1",
    });
  });

  it("finds an open PR already marked ready for review", () => {
    expect(pickDiscoveredPr([pr(1)], jobCreated)?.state).toBe("OPEN");
  });

  it("finds a merged PR updated after the job was created", () => {
    const merged = pr(1, { state: "MERGED", updatedAt: "2026-12-06T00:00:00Z" });

    expect(pickDiscoveredPr([merged], jobCreated)).toMatchObject({
      url: merged.url,
      state: "MERGED",
    });
  });

  it("ignores a merged PR from before the job was created", () => {
    expect(pickDiscoveredPr([pr(1, { state: "MERGED" })], jobCreated)).toBeUndefined();
  });

  it("prefers a recent closed PR over a historical merged one", () => {
    const merged = pr(1, { state: "MERGED" });
    const closed = pr(2, { state: "CLOSED", updatedAt: "2026-12-06T00:00:00Z" });

    expect(pickDiscoveredPr([merged, closed], jobCreated)?.url).toBe(closed.url);
  });

  it("finds a closed PR updated after the job was created", () => {
    const closed = pr(1, { state: "CLOSED", updatedAt: "2026-12-06T00:00:00Z" });

    expect(pickDiscoveredPr([closed], jobCreated)?.state).toBe("CLOSED");
  });

  it("ignores a closed PR from before the job was created", () => {
    expect(pickDiscoveredPr([pr(1, { state: "CLOSED" })], jobCreated)).toBeUndefined();
  });

  it("prefers open over merged over closed", () => {
    const closed = pr(1, { state: "CLOSED", updatedAt: "2026-12-09T00:00:00Z" });
    const merged = pr(2, { state: "MERGED", updatedAt: "2026-12-08T00:00:00Z" });
    const open = pr(3, { updatedAt: "2026-12-07T00:00:00Z" });

    expect(pickDiscoveredPr([closed, merged, open], jobCreated)?.url).toBe(open.url);
    expect(pickDiscoveredPr([closed, merged], jobCreated)?.url).toBe(merged.url);
  });

  it("prefers drafts among open PRs, then the most recently updated", () => {
    const ready = pr(1, { updatedAt: "2026-12-09T00:00:00Z" });
    const olderDraft = pr(2, { isDraft: true, updatedAt: "2026-12-06T00:00:00Z" });
    const newerDraft = pr(3, { isDraft: true, updatedAt: "2026-12-07T00:00:00Z" });

    expect(pickDiscoveredPr([ready, olderDraft, newerDraft], jobCreated)?.url).toBe(newerDraft.url);
  });

  it("prefers the repo's own open PR over a fork's PR with the same branch name", () => {
    const own = pr(1);
    const fork = pr(2, { isDraft: true, isCrossRepository: true });

    expect(pickDiscoveredPr([fork, own], jobCreated)?.url).toBe(own.url);
  });

  it("picks the most recently updated merged PR", () => {
    const older = pr(1, { state: "MERGED", updatedAt: "2026-12-06T00:00:00Z" });
    const newer = pr(2, { state: "MERGED", updatedAt: "2026-12-07T00:00:00Z" });

    expect(pickDiscoveredPr([older, newer], jobCreated)?.url).toBe(newer.url);
  });
});
