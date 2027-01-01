import type { PrAuthor, PrCheck, PrSnapshot } from "@openmill/core";
import { z } from "zod";

type PagedConnection = "reviewThreads" | "reviews";

interface WatchedPr {
  title: string;
  snapshot: PrSnapshot;
  more: Array<{ connection: PagedConnection; after: string }>;
}

interface WatchResponse {
  rateLimit: { limit: number; remaining: number; resetAt: Date };
  prs: Map<number, WatchedPr | null>;
}

const PAGE_INFO = "pageInfo { hasNextPage endCursor }";

const COMMENT_FIELDS =
  "nodes { id state viewerDidAuthor author { type: __typename login } authorAssociation }";

const NODE_FIELDS: Record<PagedConnection, string> = {
  reviewThreads: [
    "id isResolved",
    `starter: comments(first: 1) { ${COMMENT_FIELDS} }`,
    `latest: comments(last: 1) { ${COMMENT_FIELDS} }`,
  ].join(" "),
  reviews: "id state submittedAt body author { type: __typename login } authorAssociation",
};

function connectionField(connection: PagedConnection, after = ""): string {
  return `${connection}(first: 100${after}) { ${PAGE_INFO} nodes { ${NODE_FIELDS[connection]} } }`;
}

const PR_FIELDS = [
  "title state merged isDraft headRefOid baseRefName",
  "commits(last: 1) { nodes { commit { statusCheckRollup { state contexts(first: 100) { totalCount nodes {",
  "type: __typename ... on CheckRun { name status conclusion } ... on StatusContext { context state }",
  "} } } } } }",
  connectionField("reviewThreads"),
  connectionField("reviews"),
].join(" ");

export function watchQuery(numbers: number[]): string {
  const prs = numbers
    .map((number) => `pr${number}: pullRequest(number: ${number}) { ...watched }`)
    .join(" ");

  return [
    "query($owner: String!, $name: String!) {",
    "rateLimit { limit remaining resetAt }",
    `repository(owner: $owner, name: $name) { ${prs} }`,
    "}",
    `fragment watched on PullRequest { ${PR_FIELDS} }`,
  ].join(" ");
}

export function pageQuery(connection: PagedConnection): string {
  return [
    "query($owner: String!, $name: String!, $number: Int!, $after: String!) {",
    "repository(owner: $owner, name: $name) { pullRequest(number: $number) {",
    connectionField(connection, ", after: $after"),
    "} } }",
  ].join(" ");
}

const authorSchema = z.object({ type: z.string(), login: z.string() }).nullable();

const pageInfoSchema = z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() });

const commentsSchema = z.object({
  nodes: z.array(
    z.object({
      id: z.string(),
      state: z.string(),
      viewerDidAuthor: z.boolean(),
      author: authorSchema,
      authorAssociation: z.string(),
    }),
  ),
});

const threadSchema = z.object({
  id: z.string(),
  isResolved: z.boolean(),
  starter: commentsSchema,
  latest: commentsSchema,
});

const reviewSchema = z.object({
  id: z.string(),
  state: z.string(),
  submittedAt: z.string().nullable(),
  body: z.string(),
  author: authorSchema,
  authorAssociation: z.string(),
});

const threadsSchema = z.object({ pageInfo: pageInfoSchema, nodes: z.array(threadSchema) });

const reviewsSchema = z.object({ pageInfo: pageInfoSchema, nodes: z.array(reviewSchema) });

const contextSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("CheckRun"),
    name: z.string(),
    status: z.string(),
    conclusion: z.string().nullable(),
  }),
  z.object({ type: z.literal("StatusContext"), context: z.string(), state: z.string() }),
]);

const pullRequestSchema = z.object({
  title: z.string(),
  state: z.enum(["OPEN", "CLOSED", "MERGED"]),
  merged: z.boolean(),
  isDraft: z.boolean(),
  headRefOid: z.string(),
  baseRefName: z.string(),
  commits: z.object({
    nodes: z.array(
      z.object({
        commit: z.object({
          statusCheckRollup: z
            .object({
              state: z.string(),
              contexts: z.object({ totalCount: z.number(), nodes: z.array(contextSchema) }),
            })
            .nullable(),
        }),
      }),
    ),
  }),
  reviewThreads: threadsSchema,
  reviews: reviewsSchema,
});

const watchResponseSchema = z.object({
  data: z.object({
    rateLimit: z.object({ limit: z.number(), remaining: z.number(), resetAt: z.string() }),
    repository: z.record(z.string(), pullRequestSchema.nullable()),
  }),
});

function author(
  item: { author: z.infer<typeof authorSchema>; authorAssociation: string } | undefined,
): PrAuthor | null {
  if (!item?.author) {
    return null;
  }

  const { author: node, authorAssociation: association } = item;

  // GraphQL drops the [bot] suffix that GitHub shows, so put it back to match trusted_bots.
  const login =
    node.type === "Bot" && !node.login.endsWith("[bot]") ? `${node.login}[bot]` : node.login;

  return { login, association };
}

function threads(connection: z.infer<typeof threadsSchema>): PrSnapshot["threads"] {
  return connection.nodes.map((thread) => {
    const latest = thread.latest.nodes[0];

    return {
      id: thread.id,
      isResolved: thread.isResolved,
      author: author(thread.starter.nodes[0]),
      latestAuthor: author(latest),
      // GitHub also returns the gh login's draft comments from a review it hasn't submitted.
      latestCommentId: latest && latest.state !== "PENDING" ? latest.id : null,
      latestByViewer: latest?.viewerDidAuthor ?? false,
    };
  });
}

function reviews(connection: z.infer<typeof reviewsSchema>): PrSnapshot["reviews"] {
  return connection.nodes.map((review) => ({
    id: review.id,
    state: review.state,
    submittedAt: review.submittedAt,
    author: author(review),
    body: review.body,
  }));
}

function check(context: z.infer<typeof contextSchema>): PrCheck {
  if (context.type === "CheckRun") {
    return { name: context.name, status: context.status, conclusion: context.conclusion };
  }

  const pending = context.state === "PENDING" || context.state === "EXPECTED";

  return {
    name: context.context,
    status: pending ? "PENDING" : "COMPLETED",
    conclusion: pending ? null : context.state,
    kind: "status",
  };
}

function nextPage(
  connection: PagedConnection,
  pageInfo: z.infer<typeof pageInfoSchema>,
): WatchedPr["more"] {
  return pageInfo.hasNextPage && pageInfo.endCursor
    ? [{ connection, after: pageInfo.endCursor }]
    : [];
}

function watchedPr(pr: z.infer<typeof pullRequestSchema>): WatchedPr {
  const rollup = pr.commits.nodes[0]?.commit.statusCheckRollup ?? null;

  return {
    title: pr.title,
    snapshot: {
      state: pr.merged ? "MERGED" : pr.state,
      isDraft: pr.isDraft,
      headSha: pr.headRefOid,
      baseRef: pr.baseRefName,
      checks: {
        state: rollup?.state ?? null,
        checks: rollup?.contexts.nodes.map(check) ?? [],
        total: rollup?.contexts.totalCount ?? 0,
      },
      threads: threads(pr.reviewThreads),
      reviews: reviews(pr.reviews),
    },
    more: [
      ...nextPage("reviewThreads", pr.reviewThreads.pageInfo),
      ...nextPage("reviews", pr.reviews.pageInfo),
    ],
  };
}

export function parseWatchResponse(json: unknown): WatchResponse {
  const { data } = watchResponseSchema.parse(json);

  return {
    rateLimit: { ...data.rateLimit, resetAt: new Date(data.rateLimit.resetAt) },
    prs: new Map(
      Object.entries(data.repository).map(([alias, pr]) => [
        Number(alias.slice(2)),
        pr ? watchedPr(pr) : null,
      ]),
    ),
  };
}

const pageResponseSchema = z.object({
  data: z.object({
    repository: z.object({
      pullRequest: pullRequestSchema.pick({ reviewThreads: true, reviews: true }).partial(),
    }),
  }),
});

export function appendPage(snapshot: PrSnapshot, json: unknown): WatchedPr["more"] {
  const pr = pageResponseSchema.parse(json).data.repository.pullRequest;
  const more: WatchedPr["more"] = [];

  if (pr.reviewThreads) {
    snapshot.threads.push(...threads(pr.reviewThreads));
    more.push(...nextPage("reviewThreads", pr.reviewThreads.pageInfo));
  }

  if (pr.reviews) {
    snapshot.reviews.push(...reviews(pr.reviews));
    more.push(...nextPage("reviews", pr.reviews.pageInfo));
  }

  return more;
}
