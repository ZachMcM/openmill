export type PrState = "OPEN" | "CLOSED" | "MERGED";

export interface PrAuthor {
  login: string;
  association: string;
}

export interface PrCheck {
  name: string;
  status: string;
  conclusion: string | null;
  kind?: "status";
}

export interface PrChecks {
  state: string | null;
  checks: PrCheck[];
  total?: number;
}

export interface PrSnapshot {
  state: PrState;
  isDraft: boolean;
  headSha: string;
  baseRef: string;
  checks: PrChecks;
  threads: Array<{
    id: string;
    isResolved: boolean;
    author: PrAuthor | null;
    latestAuthor: PrAuthor | null;
    // Null while the latest comment is an unsubmitted draft.
    latestCommentId: string | null;
    // Whether the gh login openmill uses, which agents share, wrote the latest comment.
    latestByViewer: boolean;
  }>;
  reviews: Array<{
    id: string;
    state: string;
    submittedAt: string | null;
    author: PrAuthor | null;
    body: string;
  }>;
}

export interface PrObservation {
  state: PrState;
  headSha: string;
  checks: PrChecks;
  unresolvedThreads: string[];
  // Unresolved threads whose latest reply is untrusted wait for a trusted reply before they trigger.
  heldThreads: string[];
  latestReviewId: string | null;
  // The latest comment on each unresolved thread that isn't held.
  threadComments: Record<string, string>;
  // The newest trusted review that requests changes in its body.
  changesRequestedReviewId: string | null;
  // Threads whose latest comment the gh login wrote. Only set on a fresh fetch, never stored.
  viewerThreads?: string[];
}

export type PrEvent =
  | "merged"
  | "closed"
  | "reopened"
  | "checks_finished"
  | "review_submitted"
  | "head_moved";

const TRUSTED_ASSOCIATIONS = ["OWNER", "MEMBER", "COLLABORATOR"];

const SUCCESSFUL_CONCLUSIONS = ["SUCCESS", "NEUTRAL", "SKIPPED"];

const PENDING_ROLLUP_STATES = ["PENDING", "EXPECTED"];

export function isTrusted(author: PrAuthor | null, trustedBots: readonly string[]): boolean {
  if (!author) {
    return false;
  }

  const login = author.login.toLowerCase();

  return (
    TRUSTED_ASSOCIATIONS.includes(author.association) ||
    trustedBots.some((bot) => bot.toLowerCase() === login)
  );
}

type Review = PrSnapshot["reviews"][number];

function newest(reviews: readonly Review[]): Review | undefined {
  return reviews.reduce<Review | undefined>(
    (latest, review) =>
      !latest || (review.submittedAt as string) > (latest.submittedAt as string) ? review : latest,
    undefined,
  );
}

// GitHub keeps a review's CHANGES_REQUESTED state after its author approves.
function approvedLater(review: Review, reviews: readonly Review[]): boolean {
  return reviews.some(
    (other) =>
      other.state === "APPROVED" &&
      other.author?.login === review.author?.login &&
      (other.submittedAt as string) > (review.submittedAt as string),
  );
}

export function observe(snapshot: PrSnapshot, trustedBots: readonly string[]): PrObservation {
  const reviews = snapshot.reviews.filter(
    (review) => review.submittedAt !== null && isTrusted(review.author, trustedBots),
  );
  const changesRequested = reviews.filter(
    (review) =>
      review.state === "CHANGES_REQUESTED" &&
      review.body.trim() !== "" &&
      !approvedLater(review, reviews),
  );
  const unresolved = snapshot.threads.filter(
    (thread) => !thread.isResolved && isTrusted(thread.author, trustedBots),
  );
  const ready = unresolved.filter((thread) => isTrusted(thread.latestAuthor, trustedBots));

  return {
    state: snapshot.state,
    headSha: snapshot.headSha,
    checks: snapshot.checks,
    unresolvedThreads: unresolved.map((thread) => thread.id),
    heldThreads: unresolved
      .filter((thread) => !isTrusted(thread.latestAuthor, trustedBots))
      .map((thread) => thread.id),
    latestReviewId: newest(reviews)?.id ?? null,
    threadComments: Object.fromEntries(
      ready.flatMap(({ id, latestCommentId }) => (latestCommentId ? [[id, latestCommentId]] : [])),
    ),
    changesRequestedReviewId: newest(changesRequested)?.id ?? null,
    viewerThreads: ready.filter((thread) => thread.latestByViewer).map((thread) => thread.id),
  };
}

// A cancelled run is usually one a newer run of the same check replaced. When the newer run hasn't
// registered yet, the cancelled one counts as unfinished.
function currentChecks(checks: PrChecks): PrCheck[] {
  const replaced = new Set(
    checks.checks.filter((check) => check.conclusion !== "CANCELLED").map((check) => check.name),
  );

  return checks.checks.filter(
    (check) => check.conclusion !== "CANCELLED" || !replaced.has(check.name),
  );
}

// Only the first page of checks is fetched, so a larger matrix falls back on GitHub's rollup state.
function truncated(checks: PrChecks): boolean {
  return (checks.total ?? 0) > checks.checks.length;
}

function waitingOnUnseenChecks(checks: PrChecks): boolean {
  return (
    truncated(checks) && (checks.state === null || PENDING_ROLLUP_STATES.includes(checks.state))
  );
}

// No checks at all usually means CI hasn't registered yet, so it doesn't count as finished.
export function checksFinished(checks: PrChecks): boolean {
  const current = currentChecks(checks);

  return (
    current.length > 0 &&
    current.every((check) => check.status === "COMPLETED" && check.conclusion !== "CANCELLED") &&
    !waitingOnUnseenChecks(checks)
  );
}

function failed(check: PrCheck): boolean {
  return !SUCCESSFUL_CONCLUSIONS.includes(check.conclusion ?? "");
}

export function checksSucceeded(checks: PrChecks): boolean {
  return (
    checksFinished(checks) &&
    !currentChecks(checks).some(failed) &&
    (!truncated(checks) || checks.state === "SUCCESS")
  );
}

export function failingChecks(checks: PrChecks): string[] {
  return checksFinished(checks)
    ? currentChecks(checks)
        .filter(failed)
        .map((check) => check.name)
    : [];
}

export function diffObservation(
  previous: PrObservation | undefined,
  current: PrObservation,
): PrEvent[] {
  const events: PrEvent[] = [];
  const sameHead = previous !== undefined && previous.headSha === current.headSha;
  const finishedBefore = sameHead && checksFinished(previous.checks);

  if (current.state !== previous?.state) {
    if (current.state === "MERGED") {
      events.push("merged");
    } else if (current.state === "CLOSED") {
      events.push("closed");
    } else if (previous?.state === "CLOSED") {
      events.push("reopened");
    }
  }

  if (previous && !sameHead) {
    events.push("head_moved");
  }

  if (checksFinished(current.checks) && !finishedBefore) {
    events.push("checks_finished");
  }

  const newReview =
    current.latestReviewId !== null &&
    current.latestReviewId !== previous?.latestReviewId &&
    current.unresolvedThreads.length > 0;
  const newComment = Object.entries(current.threadComments).some(
    ([thread, comment]) => previous?.threadComments[thread] !== comment,
  );
  const newChangesRequested =
    current.changesRequestedReviewId !== null &&
    current.changesRequestedReviewId !== previous?.changesRequestedReviewId;

  if (newReview || newComment || newChangesRequested) {
    events.push("review_submitted");
  }

  return events;
}
