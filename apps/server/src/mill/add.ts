import { randomBytes } from "node:crypto";
import {
  SESSION_STATES,
  UPDATABLE_STATES,
  branchName,
  canTransition,
  checkGraph,
  deriveFileId,
  fallbackIdPrefix,
  nextAvailableId,
  parseTarget,
  slugify,
  validateJobId,
  worktreePath,
  type AddAction,
  type AddRequest,
  type JobState,
} from "@openmill/core";
import { insertJob, latestRun, listJobs, setDependencies, updateJob, type Job } from "@openmill/db";
import { ApiError } from "../http/validate.ts";
import { gitRoot, listJobBranchIds } from "../sys/git.ts";
import type { MillContext } from "./context.ts";
import { endRun } from "./lifecycle.ts";
import { repoGraph } from "./session.ts";

export async function suggestJobId(
  ctx: MillContext,
  repoPath: string,
  target: AddRequest["target"],
): Promise<string> {
  const branchIds = await listJobBranchIds(repoPath);

  return resolveDerivedId(target, undefined, jobsById(ctx, repoPath), branchIds);
}

export async function addJob(
  ctx: MillContext,
  request: AddRequest,
): Promise<{ id: string; action: AddAction }> {
  const { db, paths } = ctx;
  let requestedId: string | undefined;

  if (request.id !== undefined) {
    const validId = validateJobId(request.id);

    if (!validId.ok) {
      throw new ApiError(400, validId.error);
    }

    requestedId = validId.value;
  }

  if (request.target.kind === "none" && !request.interactive) {
    throw new ApiError(400, "a target is required unless interactive mode is enabled");
  }

  if (request.target.kind === "prompt" && request.target.text.trim() === "") {
    throw new ApiError(400, "prompt must not be empty");
  }

  let repoPath: string;

  try {
    repoPath = await gitRoot(request.repo);
  } catch {
    throw new ApiError(400, `${request.repo} is not inside a git repository; pass --repo`);
  }

  const dependsOn = [...new Set(request.dependsOn)];
  const explicitId = request.idSource === "explicit" ? requestedId : undefined;
  const branchIds = explicitId === undefined ? await listJobBranchIds(repoPath) : [];
  const existing = jobsById(ctx, repoPath);
  const id = explicitId ?? resolveDerivedId(request.target, requestedId, existing, branchIds);
  const job = existing.get(id);
  let action: AddAction;

  if (!job) {
    action = "added";
  } else if (
    UPDATABLE_STATES.includes(job.state as JobState) &&
    job.threadId === null &&
    job.prUrl === null
  ) {
    action = "updated";
  } else if (request.force) {
    if (!canTransition(job.state as JobState, "queued")) {
      throw new ApiError(409, `${id} is ${job.state} and can't be re-queued`);
    }

    action = "requeued";
  } else {
    throw new ApiError(409, `already started: ${id} (${job.state}). Pass --force to re-queue.`);
  }

  const graph = repoGraph(ctx, repoPath);

  graph.set(id, dependsOn);

  const check = checkGraph(graph, graph.keys());

  if (!check.ok) {
    throw new ApiError(400, check.error);
  }

  const provider = request.provider ?? (action === "updated" ? job?.provider : null) ?? null;
  const model = request.model ?? (action === "updated" ? job?.model : null) ?? null;
  const effort = request.effort ?? (action === "updated" ? job?.effort : null) ?? null;

  if (provider !== null && model === null) {
    throw new ApiError(400, "--provider requires --model");
  }

  if (effort !== null && (provider === null || model === null)) {
    throw new ApiError(400, "--effort requires --provider and --model");
  }

  if (job && action === "requeued") {
    const run = latestRun(db, job.key);

    if (run && !run.endedAt && SESSION_STATES.includes(job.state as JobState)) {
      endRun(ctx, run, { status: "cancelled", reason: "re-queued with --force" });
    }
  }

  const dependsOnKeys = dependsOn.map((depId) => {
    const depKey = existing.get(depId)?.key;

    if (depKey === undefined) {
      throw new ApiError(400, `${id} depends on unknown job ${depId}`);
    }

    return depKey;
  });
  const fields = {
    targetKind: request.target.kind,
    targetRef: targetRef(request.target),
    interactive: request.interactive,
    ...(request.base ? { requestedBase: request.base } : {}),
    ...(request.provider ? { provider: request.provider } : {}),
    ...(request.model ? { model: request.model } : {}),
    ...(request.effort ? { effort: request.effort } : {}),
  };

  db.transaction((tx) => {
    let jobKey: number;

    if (!job) {
      const row = insertJob(tx, {
        id,
        repoPath,
        branchName: branchName(id),
        worktreePath: worktreePath(paths, repoPath, id),
        ...fields,
      });

      jobKey = row.key;
    } else if (action === "updated") {
      updateJob(tx, job.key, fields);
      jobKey = job.key;
    } else {
      updateJob(tx, job.key, {
        ...fields,
        provider: request.provider ?? null,
        model: request.model ?? null,
        effort: request.effort ?? null,
        state: "queued",
        baseBranch: null,
        prBaseBranch: null,
        blockedReason: null,
        prUrl: null,
        threadId: null,
        threadLink: null,
        nextRun: null,
        restack: null,
      });
      jobKey = job.key;
    }

    setDependencies(tx, jobKey, dependsOnKeys);
  });

  ctx.schedule();

  return { id, action };
}

function jobsById(ctx: MillContext, repoPath: string): Map<string, Job> {
  return new Map(
    listJobs(ctx.db)
      .filter((job) => job.repoPath === repoPath)
      .map((job) => [job.id, job]),
  );
}

function derivedBase(target: AddRequest["target"]): string | undefined {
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

function resolveDerivedId(
  target: AddRequest["target"],
  requestedId: string | undefined,
  existing: ReadonlyMap<string, Job>,
  branchIds: string[],
): string {
  const base = derivedBase(target);
  const match = matchingJobId(target, base, existing);

  if (match !== undefined) {
    return match;
  }

  const taken = new Set([...existing.keys(), ...branchIds]);

  if (requestedId !== undefined && !taken.has(requestedId)) {
    return requestedId;
  }

  if (base !== undefined) {
    return nextAvailableId(base, taken);
  }

  const prefix = fallbackIdPrefix(target.kind);

  for (let attempt = 0; attempt < 32; attempt += 1) {
    const candidate = `${prefix}-${randomBytes(2).toString("hex")}`;

    if (!taken.has(candidate)) {
      return candidate;
    }
  }

  return nextAvailableId(prefix, taken);
}

function targetRef(target: AddRequest["target"]): string | null {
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
