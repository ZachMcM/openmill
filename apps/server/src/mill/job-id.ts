import { randomBytes } from "node:crypto";
import {
  deriveFileId,
  fallbackIdPrefix,
  nextAvailableId,
  parseTarget,
  slugify,
  validateJobId,
  type AddRequest,
} from "@openmill/core";
import { listJobs, type Job, type Queryable } from "@openmill/db";
import { ApiError } from "../http/validate.ts";
import { gitRoot, listJobBranchIds, resolveRepoId } from "../sys/git.ts";

export type JobErrorFormatter = (index: number, id: string | undefined, message: string) => string;

export interface NormalizedAddRequest {
  index: number;
  request: AddRequest;
  repoId: string;
  repoPath: string;
  requestedId: string | undefined;
  explicitId: string | undefined;
  dependsOn: string[];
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
  const allJobs = listJobs(db);
  const existing = new Map(
    allJobs.filter((job) => job.repoId === repoId).map((job) => [job.id, job]),
  );
  const checkoutIds = allJobs
    .filter((job) => job.repoPath === repoPath && job.repoId !== repoId)
    .map((job) => job.id);
  const taken = new Set([...existing.keys(), ...checkoutIds, ...branchIds]);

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

export async function normalizeAddRequests(
  requests: readonly AddRequest[],
  formatError: JobErrorFormatter,
): Promise<NormalizedAddRequest[]> {
  const repoRoots = new Map<string, string>();
  const repoIds = new Map<string, string>();
  const normalized: NormalizedAddRequest[] = [];

  for (const [index, request] of requests.entries()) {
    let requestedId: string | undefined;

    if (request.id !== undefined) {
      const validId = validateJobId(request.id);

      if (!validId.ok) {
        throw new ApiError(400, formatError(index, request.id, validId.error));
      }

      requestedId = validId.value;
    }

    if (request.target.kind === "none" && !request.interactive) {
      throw new ApiError(
        400,
        formatError(index, requestedId, "a target is required unless interactive mode is enabled"),
      );
    }

    if (request.target.kind === "prompt" && request.target.text.trim() === "") {
      throw new ApiError(400, formatError(index, requestedId, "prompt must not be empty"));
    }

    const dependsOnSet = new Set<string>();

    for (const rawDep of request.dependsOn) {
      const validDep = validateJobId(rawDep);

      if (!validDep.ok) {
        throw new ApiError(
          400,
          formatError(index, requestedId, `invalid dependency: ${validDep.error}`),
        );
      }

      dependsOnSet.add(validDep.value);
    }

    let repoPath = repoRoots.get(request.repo);

    if (repoPath === undefined) {
      try {
        repoPath = await gitRoot(request.repo);
      } catch {
        throw new ApiError(
          400,
          formatError(
            index,
            requestedId,
            `${request.repo} is not inside a git repository; pass --repo`,
          ),
        );
      }

      repoRoots.set(request.repo, repoPath);
    }

    let repoId = repoIds.get(repoPath);

    if (repoId === undefined) {
      repoId = await resolveRepoId(repoPath);
      repoIds.set(repoPath, repoId);
    }

    normalized.push({
      index,
      request,
      repoId,
      repoPath,
      requestedId,
      explicitId: request.idSource === "explicit" ? requestedId : undefined,
      dependsOn: [...dependsOnSet],
    });
  }

  return normalized;
}
