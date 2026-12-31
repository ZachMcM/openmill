import { randomBytes } from "node:crypto";
import {
  deriveFileId,
  fallbackIdPrefix,
  nextAvailableId,
  parseTarget,
  slugify,
  type AddRequest,
} from "@openmill/core";
import { listJobs, type Job, type Queryable } from "@openmill/db";
import { listJobBranchIds, resolveRepoId } from "../sys/git.ts";

export function jobsById(db: Queryable, repoId: string): Map<string, Job> {
  return new Map(
    listJobs(db)
      .filter((job) => job.repoId === repoId)
      .map((job) => [job.id, job]),
  );
}

export async function suggestJobId(
  db: Queryable,
  repoPath: string,
  target: AddRequest["target"],
): Promise<string> {
  const [branchIds, repoId] = await Promise.all([
    listJobBranchIds(repoPath),
    resolveRepoId(repoPath),
  ]);
  const existing = jobsById(db, repoId);
  const taken = new Set([...existing.keys(), ...branchIds]);

  return resolveDerivedId(target, undefined, existing, taken);
}

export function derivedBase(target: AddRequest["target"]): string | undefined {
  switch (target.kind) {
    case "none":
      return undefined;
    case "prompt":
      return slugify(target.text);
    case "file":
      return deriveFileId(target.path);
    case "linear":
    case "jira":
    case "notion":
    case "github": {
      const parsed = parseTarget({ target: target.url });

      return parsed.ok ? parsed.value.id : undefined;
    }
  }
}

export function sameReusableTarget(
  left: AddRequest["target"],
  right: AddRequest["target"],
  base: string | undefined,
): boolean {
  if (left.kind !== right.kind) {
    return false;
  }

  if (left.kind === "file" && right.kind === "file") {
    return left.path === right.path;
  }

  if (
    (left.kind === "linear" && right.kind === "linear") ||
    (left.kind === "jira" && right.kind === "jira") ||
    (left.kind === "github" && right.kind === "github")
  ) {
    return sameIssue(left.url, right, base);
  }

  return false;
}

function matchingJobId(
  target: AddRequest["target"],
  base: string | undefined,
  existing: ReadonlyMap<string, Job>,
): string | undefined {
  if (
    target.kind !== "file" &&
    target.kind !== "linear" &&
    target.kind !== "jira" &&
    target.kind !== "github"
  ) {
    return undefined;
  }

  const prefix = base ?? fallbackIdPrefix(target.kind);

  for (const job of existing.values()) {
    if (job.targetKind !== target.kind || job.targetRef === null) {
      continue;
    }

    const suffix = job.id.startsWith(`${prefix}-`) ? job.id.slice(prefix.length + 1) : "";
    const matchesId =
      job.id === prefix ||
      /^(?:[2-9]|[1-9]\d+)$/.test(suffix) ||
      (base === undefined && /^[0-9a-f]{4}$/.test(suffix));

    if (!matchesId) {
      continue;
    }

    if (
      target.kind === "file"
        ? job.targetRef === target.path
        : sameIssue(job.targetRef, target, base)
    ) {
      return job.id;
    }
  }

  return undefined;
}

function normalizeGitHubHost(host: string): string {
  return host === "www.github.com" ? "github.com" : host;
}

function sameIssue(
  current: string,
  target: { kind: "linear" | "jira" | "github"; url: string },
  base: string | undefined,
): boolean {
  const parsed = parseTarget({ target: current });
  const currentUrl = URL.parse(current);
  const requestedUrl = URL.parse(target.url);

  if (
    !base ||
    !parsed.ok ||
    parsed.value.target.kind !== target.kind ||
    parsed.value.id !== base ||
    !currentUrl ||
    !requestedUrl
  ) {
    return false;
  }

  if (target.kind === "linear") {
    return currentUrl.pathname.split("/issue/")[0] === requestedUrl.pathname.split("/issue/")[0];
  }

  if (target.kind === "github") {
    const [, currentOwner, currentRepo] = currentUrl.pathname.split("/");
    const [, requestedOwner, requestedRepo] = requestedUrl.pathname.split("/");

    return (
      normalizeGitHubHost(currentUrl.host) === normalizeGitHubHost(requestedUrl.host) &&
      currentOwner?.toLowerCase() === requestedOwner?.toLowerCase() &&
      currentRepo?.toLowerCase() === requestedRepo?.toLowerCase()
    );
  }

  return currentUrl.host === requestedUrl.host;
}

export function resolveDerivedId(
  target: AddRequest["target"],
  requestedId: string | undefined,
  existing: ReadonlyMap<string, Job>,
  taken: ReadonlySet<string>,
): string {
  const base = derivedBase(target);
  const match = matchingJobId(target, base, existing);

  if (match !== undefined) {
    return match;
  }

  if (requestedId !== undefined && !taken.has(requestedId)) {
    return requestedId;
  }

  if (base !== undefined) {
    return nextAvailableId(base, taken);
  }

  return randomFallbackId(fallbackIdPrefix(target.kind), taken);
}

export function randomFallbackId(prefix: string, taken: ReadonlySet<string>): string {
  for (let attempt = 0; attempt < 32; attempt += 1) {
    const candidate = `${prefix}-${randomBytes(2).toString("hex")}`;

    if (!taken.has(candidate)) {
      return candidate;
    }
  }

  return nextAvailableId(prefix, taken);
}

export function targetRef(target: AddRequest["target"]): string | null {
  switch (target.kind) {
    case "file":
      return target.path;
    case "linear":
    case "jira":
    case "notion":
    case "github":
      return target.url;
    case "prompt":
      return target.text;
    case "none":
      return null;
  }
}
