import { existsSync, readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { FINISHED_STATES, type JobState, type Paths } from "@openmill/core";
import {
  backfillJobMetadata,
  findJob,
  getJob,
  listDependencies,
  listJobs,
  type Db,
  type Job,
} from "@openmill/db";
import { socketFetch } from "../http/transport.ts";
import { resolveRepoId } from "../sys/git.ts";

const LEGACY_PROBE_TIMEOUT_MS = 2_000;
const LEGACY_STOP_TIMEOUT_MS = 10_000;
const LEGACY_POLL_MS = 100;

export type LegacyProbe =
  | { kind: "none" }
  | { kind: "legacy"; pid?: number; version?: string }
  | { kind: "state-server"; pid?: number; version?: string };

function isLegacyRepoId(job: Pick<Job, "repoId" | "repoPath">): boolean {
  return job.repoId === "" || job.repoId === job.repoPath;
}

function isActiveJob(job: Pick<Job, "state">): boolean {
  return !FINISHED_STATES.includes(job.state as JobState);
}

function legacyComponents(
  candidates: readonly Job[],
  edges: ReadonlyArray<readonly [number, number]>,
): Job[][] {
  const byKey = new Map(candidates.map((job) => [job.key, job]));
  const neighbors = new Map<number, number[]>(candidates.map((job) => [job.key, []]));

  for (const [jobKey, depKey] of edges) {
    if (byKey.has(jobKey) && byKey.has(depKey)) {
      neighbors.get(jobKey)?.push(depKey);
      neighbors.get(depKey)?.push(jobKey);
    }
  }

  // Keep PR stacks without explicit dependency edges in the same component so stackedOn stays intact.
  const byCheckoutAndBranch = Map.groupBy(
    candidates,
    (job) => `${job.repoPath}\0${job.branchName}`,
  );

  for (const job of candidates) {
    if (job.prBaseBranch === null || job.state === "merged" || job.state === "cancelled") {
      continue;
    }

    for (const parent of byCheckoutAndBranch.get(`${job.repoPath}\0${job.prBaseBranch}`) ?? []) {
      if (parent.key !== job.key) {
        neighbors.get(job.key)?.push(parent.key);
        neighbors.get(parent.key)?.push(job.key);
      }
    }
  }

  const visited = new Set<number>();
  const components: Job[][] = [];

  for (const job of candidates) {
    if (visited.has(job.key)) {
      continue;
    }

    const component: Job[] = [];
    const stack = [job.key];

    visited.add(job.key);

    while (stack.length > 0) {
      const key = stack.pop() as number;

      component.push(byKey.get(key) as Job);

      for (const next of neighbors.get(key) ?? []) {
        if (!visited.has(next)) {
          visited.add(next);
          stack.push(next);
        }
      }
    }

    components.push(component);
  }

  return components;
}

export async function migrateLocalDb(
  db: Db,
  { workerId, workerName }: { workerId: string; workerName: string },
): Promise<void> {
  db.transaction((tx) => {
    for (const job of listJobs(tx)) {
      if (job.workerId === null) {
        backfillJobMetadata(tx, job.key, {
          workerId,
          workerName: job.workerName ?? workerName,
        });
      }

      // Repair empty repoIds from a downgrade back to their repoPath so no row stays in "".
      if (job.repoId === "" && !findJob(tx, job.repoPath, job.id)) {
        backfillJobMetadata(tx, job.key, { repoId: job.repoPath });
      }
    }
  });

  const candidates = listJobs(db).filter(isLegacyRepoId);

  if (candidates.length === 0) {
    return;
  }

  const canonicalByPath = new Map<string, string>();

  for (const repoPath of new Set(candidates.map((job) => job.repoPath))) {
    canonicalByPath.set(repoPath, existsSync(repoPath) ? await resolveRepoId(repoPath) : repoPath);
  }

  const targetOf = (job: Job) => canonicalByPath.get(job.repoPath) ?? job.repoPath;
  const components = legacyComponents(candidates, listDependencies(db));
  const activeComponents = components.filter((component) => component.some(isActiveJob));
  const finishedComponents = components.filter((component) => !component.some(isActiveJob));

  db.transaction((tx) => {
    for (const group of [activeComponents, finishedComponents]) {
      const targetCounts = new Map<string, number>();

      for (const job of group.flat()) {
        const target = targetOf(job);

        if (target !== job.repoId) {
          const pair = `${target}\0${job.id}`;

          targetCounts.set(pair, (targetCounts.get(pair) ?? 0) + 1);
        }
      }

      for (const component of group) {
        const updates: Array<{ key: number; repoId: string }> = [];
        let blocked = false;

        for (const job of component) {
          const current = getJob(tx, job.key);

          if (!current || !isLegacyRepoId(current)) {
            continue;
          }

          const target = targetOf(current);

          if (target === current.repoId) {
            continue;
          }

          if (
            (targetCounts.get(`${target}\0${current.id}`) ?? 0) > 1 ||
            findJob(tx, target, current.id)
          ) {
            blocked = true;
            break;
          }

          updates.push({ key: current.key, repoId: target });
        }

        if (blocked) {
          continue;
        }

        for (const { key, repoId } of updates) {
          backfillJobMetadata(tx, key, { repoId });
        }
      }
    }
  });
}

async function probeStatus(socketPath: string): Promise<Record<string, unknown> | undefined> {
  try {
    const response = await socketFetch(socketPath)("http://openmill/status", {
      signal: AbortSignal.timeout(LEGACY_PROBE_TIMEOUT_MS),
    });

    if (!response.ok) {
      return undefined;
    }

    const body: unknown = await response.json();

    return typeof body === "object" && body !== null
      ? (body as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function readPidFile(pidPath: string): number | undefined {
  try {
    const pid = Number(readFileSync(pidPath, "utf8").trim());

    return Number.isInteger(pid) && pid > 0 ? pid : undefined;
  } catch {
    return undefined;
  }
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);

    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function findLiveDaemonOwner(
  paths: Pick<Paths, "pid" | "workerPid">,
): { label: string; pid: number } | undefined {
  for (const [label, pidPath] of [
    ["openmill worker", paths.workerPid],
    ["openmill server", paths.pid],
  ] as const) {
    const pid = readPidFile(pidPath);

    if (pid !== undefined && isPidAlive(pid)) {
      return { label, pid };
    }
  }

  return undefined;
}

export async function probeLegacyDaemon(socketPath: string): Promise<LegacyProbe> {
  if (!existsSync(socketPath)) {
    return { kind: "none" };
  }

  const status = await probeStatus(socketPath);

  if (!status) {
    return { kind: "none" };
  }

  const pid =
    typeof status.pid === "number" && Number.isInteger(status.pid) ? status.pid : undefined;
  const version = typeof status.version === "string" ? status.version : undefined;

  return typeof status.protocolVersion === "number"
    ? { kind: "state-server", pid, version }
    : { kind: "legacy", pid, version };
}

// Pre-split daemons listened on server.sock without reporting protocolVersion and closed their
// socket before draining in-flight work, closing SQLite, and removing server.pid. Shut one down
// and wait for both its socket and its PID lock to clear before opening openmill.db.
export async function stopLegacyDaemon(
  paths: Pick<Paths, "socket" | "pid">,
  log: (message: string) => void = () => {},
  options: { rejectStateServer?: boolean } = {},
): Promise<boolean> {
  const probe = await probeLegacyDaemon(paths.socket);

  if (probe.kind === "state-server") {
    if (options.rejectStateServer) {
      throw new Error(
        `an openmill state server is already running on ${paths.socket}; stop it before starting the local worker`,
      );
    }

    return false;
  }

  if (probe.kind === "none") {
    return false;
  }

  const pid = probe.pid ?? readPidFile(paths.pid);

  log(`stopping legacy openmill daemon on ${paths.socket} before starting local worker`);

  try {
    await socketFetch(paths.socket)("http://openmill/shutdown", {
      method: "POST",
      signal: AbortSignal.timeout(LEGACY_PROBE_TIMEOUT_MS),
    });
  } catch {
    // The daemon may have exited between the probe and the shutdown request.
  }

  const deadline = Date.now() + LEGACY_STOP_TIMEOUT_MS;

  while (Date.now() < deadline) {
    const socketUp = (await probeStatus(paths.socket)) !== undefined;
    const pidFileHeld = readPidFile(paths.pid);
    const lockHeld = pidFileHeld !== undefined && isPidAlive(pidFileHeld);
    // In tests an in-process stub may report process.pid without holding paths.pid.
    const processAlive = pid !== undefined && pid !== process.pid && isPidAlive(pid);

    if (!socketUp && !lockHeld && !processAlive) {
      return true;
    }

    await sleep(LEGACY_POLL_MS);
  }

  throw new Error(`legacy openmill daemon on ${paths.socket} did not stop in time`);
}
