import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import type { Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAdaptorServer } from "@hono/node-server";
import {
  DEFAULT_CONFIG,
  resolvePaths,
  type JobsEvent,
  type StateJob,
  type WorkerStateSnapshot,
} from "@openmill/core";
import { listRuns, openDb } from "@openmill/db";
import { Hono } from "hono";
import { afterEach, describe, expect, it } from "vitest";
import { startWorker } from "../daemon.ts";
import type { GitHub } from "../github/client.ts";
import { createClient } from "../http/client.ts";
import { attachSession, launch } from "../mill/session.ts";
import { makeMillDeps, makeRunner, makeStateSync } from "../mill/test-helpers.ts";
import { createStateClient, type StateClient } from "../state/client.ts";
import { startStateServer } from "../state/daemon.ts";
import { StateStore } from "../state/store.ts";
import { writeConfigValue } from "../sys/config-store.ts";
import { createEventBus } from "../sys/events.ts";
import { listenUnixSocket } from "../sys/socket-lock.ts";
import { findLiveDaemonOwner } from "./local-migration.ts";
import { WorkerStateSync } from "./state-sync.ts";

const REMOTE_URL = "https://github.com/acme/app.git";
const REPO_ID = "github.com/acme/app";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
}

function createSharedRepos(root: string): { origin: string; repoA: string; repoB: string } {
  const origin = join(root, "origin.git");
  const repoA = join(root, "machine-a", "app");
  const repoB = join(root, "machine-b", "app");

  mkdirSync(join(root, "machine-a"), { recursive: true });
  mkdirSync(join(root, "machine-b"), { recursive: true });

  git(root, "init", "-q", "--bare", origin);
  git(root, "init", "-q", "-b", "main", repoA);
  git(repoA, "config", "user.email", "a@example.com");
  git(repoA, "config", "user.name", "Worker A");
  writeFileSync(join(repoA, "README.md"), "hello\n");
  git(repoA, "add", "README.md");
  git(repoA, "commit", "-qm", "init");
  git(repoA, "remote", "add", "origin", origin);
  git(repoA, "push", "-q", "origin", "main");
  git(origin, "symbolic-ref", "HEAD", "refs/heads/main");

  git(root, "clone", "-q", origin, repoB);
  git(repoB, "config", "user.email", "b@example.com");
  git(repoB, "config", "user.name", "Worker B");

  // Point both remotes at the same canonical GitHub URL so canonicalRepoId matches,
  // and fail fast on any accidental network fetch in tests.
  git(repoA, "remote", "set-url", "origin", REMOTE_URL);
  git(repoA, "config", `http.${REMOTE_URL}.proxy`, "http://127.0.0.1:1");
  git(repoB, "remote", "set-url", "origin", REMOTE_URL);
  git(repoB, "config", `http.${REMOTE_URL}.proxy`, "http://127.0.0.1:1");

  return { origin, repoA, repoB };
}

async function waitFor<T>(
  fn: () => T | undefined | Promise<T | undefined>,
  label = "condition",
  timeoutMs = 2_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const value = await fn();

    if (value !== undefined) {
      return value;
    }

    await new Promise((resolve) => setTimeout(resolve, 20));
  }

  throw new Error(`timed out waiting for ${label}`);
}

function stubGitHub(overrides: Partial<GitHub> = {}): GitHub {
  return {
    findPr: async () => undefined,
    findOpenPr: async () => undefined,
    viewPr: async () => {
      throw new Error("unexpected viewPr");
    },
    graphql: async () => {
      throw new Error("unexpected graphql");
    },
    graphqlResetAt: async () => new Date(Date.now() + 60_000),
    editPrBase: async () => {},
    token: async () => {
      throw new Error("fast lane disabled in test");
    },
    ...overrides,
  };
}

function graphqlPrNode(
  state: "OPEN" | "CLOSED" | "MERGED",
  headSha: string,
  title: string,
  baseRefName = "main",
) {
  return {
    title,
    state,
    merged: state === "MERGED",
    isDraft: false,
    headRefOid: headSha,
    baseRefName,
    commits: {
      nodes: [
        {
          commit: {
            statusCheckRollup: { state: "SUCCESS", contexts: { totalCount: 0, nodes: [] } },
          },
        },
      ],
    },
    reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
    reviews: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
  };
}

function graphqlPrResponse(prs: Record<string, ReturnType<typeof graphqlPrNode>>) {
  return {
    data: {
      rateLimit: {
        limit: 5000,
        remaining: 4999,
        resetAt: new Date(Date.now() + 3600_000).toISOString(),
      },
      repository: prs,
    },
  };
}

describe("Worker over StateClient", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it("coordinates two workers over one Unix-socket StateServer", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "openmill-two-workers-")));
    const serverHome = join(root, "state-home");
    const homeA = join(root, "worker-a");
    const homeB = join(root, "worker-b");
    const { repoA, repoB } = createSharedRepos(root);

    cleanups.push(() => rmSync(root, { recursive: true, force: true }));

    // Configure local execution defaults for each worker.
    await writeConfigValue(resolvePaths(homeA).config, "agent", "codex");
    await writeConfigValue(resolvePaths(homeA).config, "workerName", "mac-studio");
    await writeConfigValue(resolvePaths(homeB).config, "agent", "claude");
    await writeConfigValue(resolvePaths(homeB).config, "workerName", "linux-box");

    const stateServer = await startStateServer({ version: "0.9.0-test", home: serverHome });

    cleanups.push(() => stateServer.close());

    const startedA: string[] = [];
    const interruptedA: string[] = [];
    const closedA: string[] = [];
    const liveA = new Set<string>();
    const runnerA = makeRunner({
      start: async (input) => {
        startedA.push(input.jobId);
        const threadId = `block-a-${input.jobId}`;

        liveA.add(threadId);

        return { threadId, sessionLabel: `openmill / ${input.jobId}` };
      },
      show: async (threadId) =>
        liveA.has(threadId)
          ? {
              threadId,
              status: "running",
              statusUpdatedAt: new Date(),
              pendingRequestCount: 0,
              pendingBackgroundTasks: 0,
              error: null,
            }
          : "gone",
      interrupt: async ({ threadId }) => {
        interruptedA.push(threadId);
        liveA.delete(threadId);
      },
      close: async (threadId) => {
        closedA.push(threadId);
        liveA.delete(threadId);
      },
    });

    const startedB: string[] = [];
    const liveB = new Set<string>();
    const runnerB = makeRunner({
      start: async (input) => {
        startedB.push(input.jobId);
        const threadId = `block-b-${input.jobId}`;

        liveB.add(threadId);

        return { threadId, sessionLabel: `openmill / ${input.jobId}` };
      },
      show: async (threadId) =>
        liveB.has(threadId)
          ? {
              threadId,
              status: "running",
              statusUpdatedAt: new Date(),
              pendingRequestCount: 0,
              pendingBackgroundTasks: 0,
              error: null,
            }
          : "gone",
    });

    let parentMerged = false;
    const graphqlCwdsB: string[] = [];
    const githubB = stubGitHub({
      graphql: async (cwd) => {
        graphqlCwdsB.push(cwd);

        return graphqlPrResponse({
          pr101: graphqlPrNode(
            parentMerged ? "MERGED" : "OPEN",
            parentMerged
              ? "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef"
              : "1111111111111111111111111111111111111111",
            "Parent PR",
          ),
          pr102: graphqlPrNode(
            "OPEN",
            "2222222222222222222222222222222222222222",
            "Child PR",
            "openmill/parent",
          ),
        });
      },
    });

    const stateClientA = createStateClient({ socketPath: stateServer.socketPath });
    const stateClientB = createStateClient({ socketPath: stateServer.socketPath });

    const workerA = await startWorker({
      version: "0.9.0-test",
      home: homeA,
      stateClient: stateClientA,
      runners: { rex: runnerA },
      github: stubGitHub(),
      notifier: () => {},
    });

    cleanups.push(() => workerA.close());

    const workerB = await startWorker({
      version: "0.9.0-test",
      home: homeB,
      stateClient: stateClientB,
      runners: { rex: runnerB },
      github: githubB,
      notifier: () => {},
    });

    cleanups.push(() => workerB.close());

    const cliA = createClient(workerA.socketPath);
    const cliB = createClient(workerB.socketPath);

    // Both workers report connected status and see each other in server presence.
    const statusA = await cliA.status();

    expect(statusA).toMatchObject({
      version: "0.9.0-test",
      workerId: workerA.workerId,
      workerName: "mac-studio",
      serverConnected: true,
      serverVersion: "0.9.0-test",
    });
    expect(statusA.workers.map((w) => w.name).toSorted()).toEqual(["linux-box", "mac-studio"]);

    // 1. Worker A adds parent; Worker B adds child --deps parent.
    await cliA.jobs.add({
      repo: repoA,
      id: "parent",
      idSource: "explicit",
      target: { kind: "prompt", text: "build parent" },
      dependsOn: [],
      base: "main",
      interactive: false,
      force: false,
    });
    await cliB.jobs.add({
      repo: repoB,
      id: "child",
      idSource: "explicit",
      target: { kind: "prompt", text: "build child" },
      dependsOn: ["parent"],
      interactive: false,
      force: false,
    });

    // Worker A launches parent; Worker B does NOT launch parent or child yet.
    await waitFor(() => (startedA.includes("parent") ? true : undefined));
    expect(startedB).toEqual([]);

    const parentJob = await waitFor(() => {
      const job = workerA.mill.state.findJob(REPO_ID, "parent");

      return job?.threadId === "block-a-parent" ? job : undefined;
    });

    // 2. Worker A reports parent done with an open PR -> Worker B sees child unblock and launch.
    const parentRun = workerA.mill.state.latestRun(parentJob.key)!;

    await workerA.mill.state.patchRun(parentRun.id, {
      endedAt: Date.now(),
      result: { status: "done" },
    });
    await workerA.mill.state.patchJob(parentJob.key, {
      state: "done",
      baseBranch: "origin/main",
      prBaseBranch: "main",
      prUrl: "https://github.com/acme/app/pull/101",
    });

    await waitFor(() => (startedB.includes("child") ? true : undefined));

    const childJob = await waitFor(() => {
      const job = workerB.mill.state.findJob(REPO_ID, "child");

      return job?.threadId === "block-b-child" ? job : undefined;
    });

    // Finish child so it is stacked on parent and ready to receive a restack when parent merges.
    const childRun = workerB.mill.state.latestRun(childJob.key)!;

    await workerB.mill.state.patchRun(childRun.id, {
      endedAt: Date.now(),
      result: { status: "done" },
    });
    await workerB.mill.state.patchJob(childJob.key, {
      state: "done",
      baseBranch: "origin/openmill/parent",
      prBaseBranch: "openmill/parent",
      prUrl: "https://github.com/acme/app/pull/102",
    });

    // 3. Worker B cancels a job owned by Worker A -> Worker A receives pendingAction: "cancel"
    //    and interrupts its stub runner.
    await cliA.jobs.add({
      repo: repoA,
      id: "victim",
      idSource: "explicit",
      target: { kind: "prompt", text: "cancel me" },
      dependsOn: [],
      base: "main",
      interactive: false,
      force: false,
    });

    await waitFor(() => {
      const job = workerA.mill.state.findJob(REPO_ID, "victim");

      return job?.threadId === "block-a-victim" ? job : undefined;
    });

    await cliB.jobs.cancel("victim", repoB);

    await waitFor(() => (interruptedA.includes("block-a-victim") ? true : undefined));
    await waitFor(async () => {
      const detail = await cliB.jobs.get("victim", repoB);

      return detail.state === "cancelled" && detail.pendingAction === null ? detail : undefined;
    });

    // Cross-worker prune: Worker B prunes victim (owned by Worker A) -> Worker A handles
    // pendingAction: "prune" and deletes victim from StateServer.
    await cliB.jobs.prune({ states: ["cancelled"], dryRun: false });
    await waitFor(async () => {
      const list = await cliB.jobs.list({ all: "true" });

      return list.jobs.some((job) => job.id === "victim") ? undefined : true;
    });

    const startOnA = async (id: string) => {
      await cliA.jobs.add({
        repo: repoA,
        id,
        idSource: "explicit",
        target: { kind: "prompt", text: "keep running while offline" },
        dependsOn: [],
        base: "main",
        interactive: false,
        force: false,
      });
      await waitFor(() => {
        const job = workerA.mill.state.findJob(REPO_ID, id);

        return job?.threadId === `block-a-${id}` ? job : undefined;
      }, `${id} to start`);
    };

    await startOnA("stopped");
    await cliB.jobs.cancel("stopped", repoB);
    await waitFor(async () => {
      const detail = await cliB.jobs.get("stopped", repoB);

      return detail.pendingAction === null ? detail : undefined;
    }, "stopped to be cancelled");
    await startOnA("abandoned");

    // 4. Worker A goes offline; Worker B's PrWatcher detects parent merged -> parent moves to
    //    merged and child receives restack.
    await workerA.close();
    await waitFor(async () => {
      const status = await cliB.status();

      return status.workers.find((w) => w.name === "mac-studio")?.online === false
        ? status
        : undefined;
    });

    // Cancelling and pruning its jobs says that Worker A still has to act on them. Prune leaves out
    // a job whose agent Worker A hasn't stopped yet.
    expect(await cliB.jobs.cancel("abandoned", repoB)).toEqual({
      state: "cancelled",
      interrupted: false,
      stillRunning: true,
      offlineWorker: "mac-studio",
    });
    expect(await cliB.jobs.prune({ states: ["cancelled"], dryRun: false })).toMatchObject({
      pruned: [],
      pending: [{ id: "stopped", state: "cancelled", worker: "mac-studio" }],
    });

    parentMerged = true;

    // Trigger Worker B's PR watcher poll (simulated via reconcile / watcher refresh on parent).
    const seenParentOnB = await waitFor(() => workerB.mill.state.findJob(REPO_ID, "parent"));

    expect(seenParentOnB.workerId).toBe(workerA.workerId);
    await workerB.mill.reconcile();

    await waitFor(async () => {
      const detail = await cliB.jobs.get("parent", repoB);

      return detail.state === "merged" ? detail : undefined;
    });

    // Worker B used its own local checkout repoB (never Worker A's repoA) to poll parent's PR.
    expect(graphqlCwdsB).toContain(repoB);
    expect(graphqlCwdsB).not.toContain(repoA);

    const restackedChild = await waitFor(() => {
      const job = workerB.mill.state.findJob(REPO_ID, "child");

      return job?.restack?.base === "main" ? job : undefined;
    });

    expect(restackedChild.restack).toEqual({
      base: "main",
      cut: "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
    });
  });

  it("shuts down a legacy pre-split daemon on server.sock before opening local mode", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "openmill-legacy-upgrade-")));
    const paths = resolvePaths(root);

    cleanups.push(() => rmSync(root, { recursive: true, force: true }));

    let legacyShutdownCalled = false;
    let legacyDrained = false;
    let legacyServer!: Server;

    // Hold server.pid like a real pre-split daemon that closes its socket before draining.
    writeFileSync(paths.pid, String(process.pid), { mode: 0o600 });

    const legacyApp = new Hono()
      .get("/status", (c) =>
        c.json({ version: "0.0.1-legacy", pid: process.pid, running: 0, queued: 0 }),
      )
      .post("/shutdown", (c) => {
        legacyShutdownCalled = true;
        setImmediate(() => {
          legacyServer.close(() => {
            rmSync(paths.socket, { force: true });
            setTimeout(() => {
              legacyDrained = true;
              rmSync(paths.pid, { force: true });
            }, 150);
          });
        });

        return c.json({ ok: true });
      });

    legacyServer = createAdaptorServer({ fetch: legacyApp.fetch }) as Server;
    await listenUnixSocket(legacyServer, paths.socket);
    cleanups.push(async () => {
      if (legacyServer.listening) {
        await new Promise<void>((resolve) => legacyServer.close(() => resolve()));
      }
    });

    const worker = await startWorker({
      version: "0.2.0-test",
      home: root,
      runners: { rex: makeRunner() },
      github: stubGitHub(),
      notifier: () => {},
    });

    cleanups.push(() => worker.close());

    expect(legacyShutdownCalled).toBe(true);
    expect(legacyDrained).toBe(true);
    expect(existsSync(paths.pid)).toBe(true);
    expect(existsSync(paths.workerSocket)).toBe(true);

    const cli = createClient(worker.socketPath);
    const status = await cli.status();

    expect(status).toMatchObject({
      version: "0.2.0-test",
      workerId: worker.workerId,
      activeServer: "local",
      serverConnected: true,
      serverVersion: "0.2.0-test",
      running: 0,
      queued: 0,
    });

    // Verify GET /events SSE proxy works end-to-end through worker.sock.
    const events: JobsEvent[] = [];
    const abort = new AbortController();
    const stream = cli.events.stream(
      {},
      {
        signal: abort.signal,
        onEvent: (event) => {
          events.push(event);
          abort.abort();
        },
      },
    );

    await stream;
    expect(events[0]).toEqual({ event: "snapshot", data: { jobs: [], hidden: 0 } });
  });

  it("refuses to open local mode when a standalone state server already owns server.sock", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "openmill-state-conflict-")));

    cleanups.push(() => rmSync(root, { recursive: true, force: true }));

    const stateServer = await startStateServer({ version: "0.2.0-test", home: root });

    cleanups.push(() => stateServer.close());

    await expect(
      startWorker({
        version: "0.2.0-test",
        home: root,
        runners: { rex: makeRunner() },
        github: stubGitHub(),
        notifier: () => {},
      }),
    ).rejects.toThrow(/state server is already running/);
  });

  it("ignores stale out-of-order SSE snapshots with an older revision", () => {
    const sync = new WorkerStateSync({
      workerId: "w-1",
      workerName: () => "laptop",
    });
    const baseJob: StateJob = {
      key: 1,
      id: "j1",
      repoId: REPO_ID,
      repoPath: "/repo",
      targetKind: "prompt",
      targetRef: "hi",
      interactive: false,
      baseBranch: null,
      prBaseBranch: null,
      requestedBase: null,
      branchName: "openmill/j1",
      worktreePath: "/wt/j1",
      runner: "rex",
      agent: "claude",
      model: null,
      effort: null,
      state: "queued",
      blockedReason: null,
      pendingInputReason: null,
      waitReason: null,
      prUrl: null,
      prTitle: null,
      threadId: null,
      sessionLabel: null,
      threadLink: null,
      agentSessionId: null,
      rexSessionId: null,
      nextRun: null,
      takeover: null,
      restack: null,
      workerId: "w-1",
      workerName: "laptop",
      pendingAction: null,
      createdAt: 1,
      updatedAt: 1,
    };

    expect(
      sync.applySnapshot({
        revision: 5,
        jobs: [{ ...baseJob, state: "running" }],
        runs: [],
        observations: [],
        dependencies: [],
      }),
    ).toBe(true);
    expect(sync.getJob(1)?.state).toBe("running");

    // A delayed snapshot from revision 4 must not regress the cache back to queued.
    expect(
      sync.applySnapshot({
        revision: 4,
        jobs: [{ ...baseJob, state: "queued" }],
        runs: [],
        observations: [],
        dependencies: [],
      }),
    ).toBe(false);
    expect(sync.getJob(1)?.state).toBe("running");
  });

  it("does not let a delayed write reply overwrite a newer snapshot, and resets revision only on new serverId", async () => {
    const baseJob: StateJob = {
      key: 1,
      id: "j1",
      repoId: REPO_ID,
      repoPath: "/repo",
      targetKind: "prompt",
      targetRef: "hi",
      interactive: false,
      baseBranch: null,
      prBaseBranch: null,
      requestedBase: null,
      branchName: "openmill/j1",
      worktreePath: "/wt/j1",
      runner: "rex",
      agent: "claude",
      model: null,
      effort: null,
      state: "running",
      blockedReason: null,
      pendingInputReason: null,
      waitReason: null,
      prUrl: null,
      prTitle: null,
      threadId: null,
      sessionLabel: null,
      threadLink: null,
      agentSessionId: null,
      rexSessionId: null,
      nextRun: null,
      takeover: null,
      restack: null,
      workerId: "w-1",
      workerName: "laptop",
      pendingAction: null,
      createdAt: 1,
      updatedAt: 1,
    };
    const delayed = Promise.withResolvers<{ job: StateJob; revision: number }>();
    const sync = new WorkerStateSync({ workerId: "w-1", workerName: () => "laptop" });

    sync.attach({
      worker: {
        patchJob: () => delayed.promise,
      },
    } as unknown as StateClient);

    sync.applySnapshot({
      serverId: "srv-a",
      revision: 1,
      jobs: [baseJob],
      runs: [],
      observations: [],
      dependencies: [],
    });

    const patchPromise = sync.patchJob(1, { threadId: "block-1" });

    // Newer cancellation snapshot arrives before the older patch reply resolves.
    expect(
      sync.applySnapshot({
        serverId: "srv-a",
        revision: 3,
        jobs: [{ ...baseJob, state: "cancelled", pendingAction: "cancel" }],
        runs: [],
        observations: [],
        dependencies: [],
      }),
    ).toBe(true);

    delayed.resolve({ job: { ...baseJob, threadId: "block-1" }, revision: 2 });
    await patchPromise;

    expect(sync.getJob(1)?.state).toBe("cancelled");
    expect(sync.getJob(1)?.pendingAction).toBe("cancel");

    // Reconnect snapshot from the same server with older revision is ignored; a new serverId resets.
    expect(
      sync.applySnapshot({
        serverId: "srv-a",
        revision: 2,
        jobs: [baseJob],
        runs: [],
        observations: [],
        dependencies: [],
      }),
    ).toBe(false);
    expect(
      sync.applySnapshot({
        serverId: "srv-b",
        revision: 1,
        jobs: [baseJob],
        runs: [],
        observations: [],
        dependencies: [],
      }),
    ).toBe(true);
    expect(sync.getJob(1)?.state).toBe("running");
  });

  it("closes a newly launched session if cancel lands between patchRun and patchJob", async () => {
    const db = openDb(":memory:");

    try {
      const { store, stateClient, state } = makeStateSync(db, "w-1", "laptop");

      await stateClient.jobs.add({
        repoId: REPO_ID,
        repoPath: "/repo",
        worktreePath: "/wt/j1",
        target: { kind: "prompt", text: "build" },
        id: "j1",
        runner: "rex",
        agent: "claude",
        workerId: "w-1",
        workerName: "laptop",
      });
      await state.refresh();
      const jobKey = state.jobs()[0]!.key;
      const { job, run } = await state.claimLaunch(jobKey);
      const closed: string[] = [];

      // Intercept patchJob to cancel the job on the state server right before patchJob runs.
      const originalPatchJob = stateClient.worker.patchJob.bind(stateClient.worker);
      let cancelledOnce = false;

      stateClient.worker.patchJob = async (key, patch) => {
        if (!cancelledOnce) {
          cancelledOnce = true;
          await stateClient.jobs.cancel("j1", REPO_ID);
        }

        return originalPatchJob(key, patch);
      };

      const attached = await attachSession(
        makeMillDeps({
          db,
          state,
          workerId: "w-1",
          runners: {
            rex: makeRunner({
              close: async (threadId) => {
                closed.push(threadId);
              },
            }),
          },
        }),
        job,
        run,
        { threadId: "block-new", sessionLabel: "tab" },
      );

      expect(attached).toBe(false);
      expect(closed).toEqual(["block-new"]);
      expect(store.workerSnapshot("w-1").jobs[0]?.pendingAction).toBeNull();
    } finally {
      db.close();
    }
  });

  it("keeps a started session when the server restarts before it is saved", async () => {
    const db = openDb(":memory:");

    try {
      const { store, stateClient, state } = makeStateSync(db, "w-1", "laptop");

      await stateClient.jobs.add({
        repoId: REPO_ID,
        repoPath: "/repo",
        worktreePath: "/wt/j1",
        target: { kind: "prompt", text: "build" },
        id: "j1",
        runner: "rex",
        agent: "claude",
        workerId: "w-1",
        workerName: "laptop",
      });
      await state.refresh();

      const { job, run } = await state.claimLaunch(state.jobs()[0]!.key);
      const patchJob = stateClient.worker.patchJob.bind(stateClient.worker);
      let failures = 2;

      stateClient.worker.patchJob = async (key, patch) => {
        if (failures > 0) {
          failures -= 1;
          throw Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
        }

        return patchJob(key, patch);
      };

      const deps = makeMillDeps({ db, state, workerId: "w-1" });

      expect(await attachSession(deps, job, run, { threadId: "block-new" }, 1)).toBe(true);
      expect(store.workerSnapshot("w-1").jobs[0]).toMatchObject({
        state: "running",
        threadId: "block-new",
      });
    } finally {
      db.close();
    }
  });

  it("survives losing the server while a launch fails, then records the failure", async () => {
    const db = openDb(":memory:");

    try {
      const { store, stateClient, state } = makeStateSync(db, "w-1", "laptop");

      await stateClient.jobs.add({
        repoId: REPO_ID,
        repoPath: "/repo",
        worktreePath: "/wt/j1",
        target: { kind: "prompt", text: "build" },
        id: "j1",
        runner: "rex",
        agent: "claude",
        workerId: "w-1",
        workerName: "laptop",
      });
      await state.refresh();

      const patchRun = stateClient.worker.patchRun.bind(stateClient.worker);
      let failures = 1;

      stateClient.worker.patchRun = async (id, patch) => {
        if (failures > 0) {
          failures -= 1;
          throw Object.assign(new Error("connect ENOENT"), { code: "ENOENT", syscall: "connect" });
        }

        return patchRun(id, patch);
      };

      const deps = makeMillDeps({
        db,
        state,
        workerId: "w-1",
        runners: { rex: makeRunner({ ready: async () => ({ ok: false, reason: "no agent" }) }) },
      });

      launch(deps, state.jobs()[0]!.key, DEFAULT_CONFIG);
      await deps.launches.drain();

      expect(failures).toBe(0);
      expect(store.workerSnapshot("w-1").jobs[0]?.state).toBe("failed");
    } finally {
      db.close();
    }
  });

  it("rejects replayed atomic resume createRun calls without creating duplicate open runs", () => {
    const db = openDb(":memory:");

    try {
      const store = new StateStore({ db, events: createEventBus() });

      store.add({
        repoId: REPO_ID,
        repoPath: "/repo",
        worktreePath: "/wt/j1",
        target: { kind: "prompt", text: "build" },
        id: "j1",
        runner: "rex",
        agent: "claude",
        workerId: "w-1",
        workerName: "laptop",
      });
      const jobKey = store.workerSnapshot("w-1").jobs[0]!.key;
      const { run } = store.claimLaunch(jobKey, "w-1");

      store.patchRun(run.id, { endedAt: Date.now() });
      store.patchJob(jobKey, {
        workerId: "w-1",
        state: "failed",
        blockedReason: "boom",
      });

      const first = store.createRun(jobKey, {
        workerId: "w-1",
        kind: "feature",
        agent: "claude",
        setState: "running",
      });

      expect(first.job.state).toBe("running");
      expect(() =>
        store.createRun(jobKey, {
          workerId: "w-1",
          kind: "feature",
          agent: "claude",
          setState: "running",
        }),
      ).toThrow(/cannot move j1 from running to running/);
      expect(listRuns(db, jobKey).filter((item) => item.endedAt === null)).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  it("detects live PID lock owners before destructive uninstall purge", () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "openmill-pid-owner-")));

    cleanups.push(() => rmSync(home, { recursive: true, force: true }));
    const paths = resolvePaths(home);

    expect(findLiveDaemonOwner(paths)).toBeUndefined();

    writeFileSync(paths.pid, `${process.pid}\n`);
    expect(findLiveDaemonOwner(paths)).toEqual({ label: "openmill server", pid: process.pid });

    rmSync(paths.pid, { force: true });
    writeFileSync(paths.workerPid, `${process.pid}\n`);
    expect(findLiveDaemonOwner(paths)).toEqual({ label: "openmill worker", pid: process.pid });
  });

  it("reconnects WorkerStateSync with backoff and runs onConnect on initial connect and reconnect", async () => {
    const emptySnapshot: WorkerStateSnapshot = {
      jobs: [],
      runs: [],
      observations: [],
      dependencies: [],
    };
    const updatedJob: StateJob = {
      key: 1,
      id: "j1",
      repoId: REPO_ID,
      repoPath: "/repo",
      targetKind: "prompt",
      targetRef: "hi",
      interactive: false,
      baseBranch: null,
      prBaseBranch: null,
      requestedBase: null,
      branchName: "openmill/j1",
      worktreePath: "/wt/j1",
      runner: "rex",
      agent: "claude",
      model: null,
      effort: null,
      state: "queued",
      blockedReason: null,
      pendingInputReason: null,
      waitReason: null,
      prUrl: null,
      prTitle: null,
      threadId: null,
      sessionLabel: null,
      threadLink: null,
      agentSessionId: null,
      rexSessionId: null,
      nextRun: null,
      takeover: null,
      restack: null,
      workerId: "w-1",
      workerName: "laptop",
      pendingAction: null,
      createdAt: 1,
      updatedAt: 1,
    };

    let attempts = 0;
    let connects = 0;
    let updates = 0;
    const fakeClient = {
      worker: {
        events: async (
          _query: { workerId: string; workerName: string },
          {
            signal,
            onEvent,
          }: {
            signal: AbortSignal;
            onEvent: (event: { event: "snapshot" | "update"; data: WorkerStateSnapshot }) => void;
          },
        ) => {
          attempts += 1;

          if (attempts === 1) {
            onEvent({ event: "snapshot", data: emptySnapshot });
            throw new Error("tunnel dropped");
          }

          onEvent({ event: "snapshot", data: { ...emptySnapshot, jobs: [updatedJob] } });
          onEvent({ event: "update", data: { ...emptySnapshot, jobs: [updatedJob] } });

          await new Promise<void>((resolve) => {
            if (signal.aborted) {
              resolve();
            } else {
              signal.addEventListener("abort", () => resolve(), { once: true });
            }
          });
        },
      },
    } as unknown as StateClient;

    const sync = new WorkerStateSync({
      workerId: "w-1",
      workerName: () => "laptop",
      minBackoffMs: 10,
      maxBackoffMs: 40,
      onConnect: () => {
        connects += 1;
      },
      onUpdate: () => {
        updates += 1;
      },
    });

    cleanups.push(() => sync.close());

    await sync.connect(fakeClient);
    await waitFor(() => (connects >= 2 && updates >= 1 ? true : undefined));

    expect(attempts).toBe(2);
    expect(connects).toBe(2);
    expect(updates).toBe(1);
    expect(sync.isConnected()).toBe(true);
    expect(sync.ownedJobs().map((job) => job.id)).toEqual(["j1"]);
  });

  it("does not fail an in-flight launch when reconcile runs on SSE reconnect", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "openmill-reconnect-launch-")));
    const { repoA } = createSharedRepos(root);

    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    await writeConfigValue(resolvePaths(root).config, "agent", "claude");

    const readyGate = Promise.withResolvers<void>();
    const readyStarted = Promise.withResolvers<void>();
    const worker = await startWorker({
      version: "0.2.0-test",
      home: root,
      runners: {
        rex: makeRunner({
          ready: async () => {
            readyStarted.resolve();
            await readyGate.promise;

            return { ok: true };
          },
          start: async () => ({ threadId: "block-live", sessionLabel: "openmill / launch-job" }),
          show: async () => ({
            threadId: "block-live",
            status: "running",
            statusUpdatedAt: new Date(),
            pendingRequestCount: 0,
            pendingBackgroundTasks: 0,
            error: null,
          }),
        }),
      },
      github: stubGitHub(),
      notifier: () => {},
    });

    cleanups.push(() => worker.close());

    const cli = createClient(worker.socketPath);

    await cli.jobs.add({
      repo: repoA,
      id: "launch-job",
      idSource: "explicit",
      target: { kind: "prompt", text: "work" },
      dependsOn: [],
      base: "main",
      interactive: false,
      force: false,
    });

    await readyStarted.promise;
    // Simulate SSE reconnect calling reconcile() while startRun() is paused before deliveredAt.
    await worker.mill.reconcile();
    readyGate.resolve();

    const attached = await waitFor(async () => {
      const detail = await cli.jobs.get("launch-job", repoA);

      return detail.threadId === "block-live" ? detail : undefined;
    });

    expect(attached.state).toBe("running");
  });

  it("reports all locally pruned jobs and interrupts a cancelled local job once despite SSE", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "openmill-local-actions-")));
    const { repoA } = createSharedRepos(root);

    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    await writeConfigValue(resolvePaths(root).config, "agent", "claude");

    let interrupts = 0;
    const live = new Set<string>();
    const worker = await startWorker({
      version: "0.2.0-test",
      home: root,
      runners: {
        rex: makeRunner({
          start: async (input) => {
            const threadId = `block-${input.jobId}`;

            live.add(threadId);

            return { threadId, sessionLabel: `openmill / ${input.jobId}` };
          },
          show: async (threadId) =>
            live.has(threadId)
              ? {
                  threadId,
                  status: "running",
                  statusUpdatedAt: new Date(),
                  pendingRequestCount: 0,
                  pendingBackgroundTasks: 0,
                  error: null,
                }
              : "gone",
          interrupt: async ({ threadId }) => {
            interrupts += 1;
            live.delete(threadId);
          },
          close: async (threadId) => {
            live.delete(threadId);
          },
        }),
      },
      github: stubGitHub(),
      notifier: () => {},
    });

    cleanups.push(() => worker.close());

    const cli = createClient(worker.socketPath);

    await cli.jobs.add({
      repo: repoA,
      id: "slow",
      idSource: "explicit",
      target: { kind: "prompt", text: "slow" },
      dependsOn: [],
      base: "main",
      interactive: false,
      force: false,
    });
    await cli.jobs.add({
      repo: repoA,
      id: "fast",
      idSource: "explicit",
      target: { kind: "prompt", text: "fast" },
      dependsOn: ["slow"],
      interactive: false,
      force: false,
    });

    const slowJob = await waitFor(() => {
      const job = worker.mill.state.findJob(REPO_ID, "slow");

      return job?.threadId === "block-slow" ? job : undefined;
    });

    // Give slow a real clean worktree on disk so its prune takes longer than fast's.
    git(repoA, "worktree", "add", "-q", slowJob.worktreePath, "-b", slowJob.branchName, "main");

    const cancelResult = await cli.jobs.cancel("slow", repoA);

    expect(cancelResult).toEqual({ state: "cancelled", interrupted: true, stillRunning: false });
    expect(interrupts).toBe(1);

    await cli.jobs.cancel("fast", repoA);

    const pruned = await cli.jobs.prune({ states: ["cancelled"], dryRun: false });

    expect(pruned.pruned.map((job) => job.id).toSorted()).toEqual(["fast", "slow"]);
    expect(existsSync(slowJob.worktreePath)).toBe(false);
  });

  it("keeps the worktree when PrWatcher detects a merge while an owned session is still live", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "openmill-live-merge-")));
    const { repoA } = createSharedRepos(root);

    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    await writeConfigValue(resolvePaths(root).config, "agent", "claude");

    let closedSession = false;
    let merged = false;
    const worker = await startWorker({
      version: "0.2.0-test",
      home: root,
      runners: {
        rex: makeRunner({
          start: async () => ({ threadId: "block-live", sessionLabel: "openmill / live-job" }),
          // Idle (not busy) so removeWorktreeIfSafe would remove it unless prEnded sees live === true.
          show: async () => ({
            threadId: "block-live",
            status: "idle",
            statusUpdatedAt: new Date(Date.now() - 60_000),
            pendingRequestCount: 0,
            pendingBackgroundTasks: 0,
            error: null,
          }),
          close: async () => {
            closedSession = true;
          },
        }),
      },
      github: stubGitHub({
        graphql: async () =>
          graphqlPrResponse({
            pr101: graphqlPrNode(
              merged ? "MERGED" : "OPEN",
              git(repoA, "rev-parse", "HEAD"),
              "Live PR",
            ),
          }),
      }),
      notifier: () => {},
    });

    cleanups.push(() => worker.close());

    const cli = createClient(worker.socketPath);

    await cli.jobs.add({
      repo: repoA,
      id: "live-job",
      idSource: "explicit",
      target: { kind: "prompt", text: "live" },
      dependsOn: [],
      base: "main",
      interactive: false,
      force: false,
    });

    const job = await waitFor(() => {
      const found = worker.mill.state.findJob(REPO_ID, "live-job");

      return found?.threadId === "block-live" ? found : undefined;
    });

    git(repoA, "worktree", "add", "-q", job.worktreePath, "-b", job.branchName, "main");
    await worker.mill.state.patchJob(job.key, {
      baseBranch: "origin/main",
      prBaseBranch: "main",
      prUrl: "https://github.com/acme/app/pull/101",
    });

    merged = true;
    await worker.mill.reconcile();

    await waitFor(async () => {
      const detail = await cli.jobs.get("live-job", repoA);

      return detail.state === "merged" ? detail : undefined;
    });

    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(closedSession).toBe(false);
    expect(existsSync(job.worktreePath)).toBe(true);
  });
});
