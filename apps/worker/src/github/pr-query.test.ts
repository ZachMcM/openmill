import { describe, expect, it } from "vitest";
import fixture from "./pr-query.fixture.json" with { type: "json" };
import { appendPage, parseWatchResponse } from "./pr-query.ts";

describe("parseWatchResponse", () => {
  it("turns a recorded watch query response into snapshots", () => {
    const { rateLimit, prs } = parseWatchResponse(fixture);

    expect(rateLimit).toEqual({
      limit: 5000,
      remaining: 4956,
      resetAt: new Date("2026-11-17T22:25:30Z"),
    });
    expect(prs.get(1)?.snapshot).toMatchObject({ state: "MERGED", threads: [], reviews: [] });
    expect(prs.get(2)).toEqual({
      title: "feat: watch PR titles",
      snapshot: {
        state: "OPEN",
        isDraft: true,
        headSha: "fbb1dc8d8881b713ad41ef21bc2f64077276f959",
        baseRef: "main",
        checks: {
          state: "PENDING",
          checks: [
            { name: "Check (ubuntu-latest)", status: "COMPLETED", conclusion: "SUCCESS" },
            { name: "Check (windows-latest)", status: "IN_PROGRESS", conclusion: null },
            { name: "GitGuardian Security Checks", status: "COMPLETED", conclusion: "SUCCESS" },
            {
              name: "netlify/deploy-preview",
              status: "COMPLETED",
              conclusion: "SUCCESS",
              kind: "status",
            },
          ],
          total: 4,
        },
        threads: [
          {
            id: "PRRT_kwDOQ1",
            isResolved: false,
            author: { login: "ZachMcM", association: "OWNER" },
            latestAuthor: { login: "drive-by", association: "NONE" },
            latestCommentId: "PRRC_kwDOC1b",
            latestByViewer: false,
          },
          {
            id: "PRRT_kwDOQ2",
            isResolved: false,
            author: { login: "copilot-pull-request-reviewer[bot]", association: "NONE" },
            latestAuthor: { login: "copilot-pull-request-reviewer[bot]", association: "NONE" },
            latestCommentId: "PRRC_kwDOC2",
            latestByViewer: false,
          },
          {
            id: "PRRT_kwDOQ3",
            isResolved: true,
            author: null,
            latestAuthor: null,
            latestCommentId: "PRRC_kwDOC3",
            latestByViewer: false,
          },
        ],
        reviews: [
          {
            id: "PRR_kwDOR1",
            state: "COMMENTED",
            submittedAt: "2026-11-17T21:04:11Z",
            author: { login: "ZachMcM", association: "OWNER" },
            body: "",
          },
          {
            id: "PRR_kwDOR2",
            state: "PENDING",
            submittedAt: null,
            author: { login: "drive-by", association: "NONE" },
            body: "Still drafting",
          },
        ],
      },
      more: [{ connection: "reviewThreads", after: "Y3Vyc29yOnYyOpHOThreads" }],
    });
  });

  it("drops the comment ID of an unsubmitted draft", () => {
    const json = structuredClone(fixture);
    const draft = json.data.repository.pr2.reviewThreads.nodes[1]?.latest.nodes[0];

    if (draft) {
      draft.state = "PENDING";
    }

    expect(parseWatchResponse(json).prs.get(2)?.snapshot.threads[1]).toMatchObject({
      id: "PRRT_kwDOQ2",
      latestCommentId: null,
    });
  });

  it("reports how many checks exist beyond the fetched page", () => {
    const json = structuredClone(fixture);
    const pr = json.data.repository.pr2;

    if (pr.commits.nodes[0]?.commit.statusCheckRollup) {
      pr.commits.nodes[0].commit.statusCheckRollup.contexts.totalCount = 140;
    }

    expect(parseWatchResponse(json).prs.get(2)?.snapshot.checks).toMatchObject({
      state: "PENDING",
      total: 140,
    });
  });

  it("appends later pages and reports whether more remain", () => {
    const snapshot = parseWatchResponse(fixture).prs.get(2)?.snapshot;
    const dev = {
      id: "PRRC_kwDOC4",
      state: "SUBMITTED",
      viewerDidAuthor: true,
      author: { type: "User", login: "dev" },
      authorAssociation: "MEMBER",
    };
    const page = {
      data: {
        repository: {
          pullRequest: {
            reviewThreads: {
              pageInfo: { hasNextPage: false, endCursor: "end" },
              nodes: [
                {
                  id: "PRRT_kwDOQ4",
                  isResolved: false,
                  starter: { nodes: [dev] },
                  latest: { nodes: [dev] },
                },
              ],
            },
          },
        },
      },
    };

    expect(snapshot && appendPage(snapshot, page)).toEqual([]);
    expect(snapshot?.threads.map((thread) => thread.id)).toEqual([
      "PRRT_kwDOQ1",
      "PRRT_kwDOQ2",
      "PRRT_kwDOQ3",
      "PRRT_kwDOQ4",
    ]);
    expect(snapshot?.threads.at(-1)).toMatchObject({
      latestCommentId: "PRRC_kwDOC4",
      latestByViewer: true,
    });
  });
});
