import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JobsEvent, WorkerStateEvent } from "@openmill/core";
import { openDb, type Db } from "@openmill/db";
import { afterEach, describe, expect, it } from "vitest";
import { ApiClientError } from "../http/transport.ts";
import { createEventBus } from "../sys/events.ts";
import { createStateApp } from "./app.ts";
import { createStateClient, type StateClient } from "./client.ts";
import { startStateServer } from "./daemon.ts";
import { StateStore } from "./store.ts";

const REPO_ID = "github.com/acme/app";

async function waitFor<T>(
  fn: () => T | undefined | Promise<T | undefined>,
  timeoutMs = 3_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const value = await fn();

    if (value !== undefined) {
      return value;
    }

    await new Promise((resolve) => setTimeout(resolve, 15));
  }

  throw new Error("timed out waiting for condition");
}

async function runClientSuite(client: StateClient): Promise<void> {
  // Connect Worker A over /worker/events and verify presence in GET /status.
  const workerAEvents: WorkerStateEvent[] = [];
  const abortA = new AbortController();
  const streamA = client.worker.events(
    { workerId: "worker-a", workerName: "macbook" },
    {
      signal: abortA.signal,
      onEvent: (event) => workerAEvents.push(event),
    },
  );

  await waitFor(() => workerAEvents.find((event) => event.event === "snapshot"));

  const statusOnline = await client.status();

  expect(statusOnline.version).toBe("0.1.0-test");
  expect(statusOnline.protocolVersion).toBe(2);
  expect(statusOnline.workers).toEqual([
    expect.objectContaining({ id: "worker-a", name: "macbook", online: true }),
  ]);
  expect(statusOnline.workers[0]?.connectedAt).toBeTypeOf("number");

  // Subscribe to CLI /events stream as well.
  const jobEvents: JobsEvent[] = [];
  const abortJobs = new AbortController();
  const jobStream = client.events.stream(
    {},
    {
      signal: abortJobs.signal,
      onEvent: (event) => jobEvents.push(event),
    },
  );

  await waitFor(() => jobEvents.find((event) => event.event === "snapshot"));

  // Worker A adds parent; Worker B adds child depending on parent.
  await client.jobs.add({
    workerId: "worker-a",
    workerName: "macbook",
    repoId: REPO_ID,
    repoPath: "/repos/macbook/app",
    target: { kind: "prompt", text: "build parent" },
    id: "parent",
    runner: "rex",
    agent: "codex",
    worktreePath: "/worktrees/macbook/parent",
  });
  await client.jobs.add({
    workerId: "worker-b",
    workerName: "linux-dev",
    repoId: REPO_ID,
    repoPath: "/repos/linux/app",
    target: { kind: "prompt", text: "build child" },
    id: "child",
    dependsOn: ["parent"],
    runner: "rex",
    agent: "claude",
    worktreePath: "/worktrees/linux/child",
  });

  // Status shows worker-a online and worker-b offline (seen on active job).
  const statusBoth = await client.status();

  expect(statusBoth.queued).toBe(2);
  expect(statusBoth.workers).toEqual([
    expect.objectContaining({ id: "worker-a", name: "macbook", online: true }),
    expect.objectContaining({
      id: "worker-b",
      name: "linux-dev",
      online: false,
      connectedAt: null,
    }),
  ]);

  const snapA = await client.worker.state("worker-a");
  const parent = snapA.jobs.find((job) => job.id === "parent")!;
  const snapB = await client.worker.state("worker-b");
  const child = snapB.jobs.find((job) => job.id === "child")!;

  expect(snapB.jobs.map((job) => job.id).toSorted()).toEqual(["child", "parent"]);

  // Atomic launch claim: wrong worker gets 409, owner succeeds, second claim gets 409.
  await expect(client.worker.claimLaunch(parent.key, "worker-b")).rejects.toMatchObject({
    status: 409,
  });

  const claimed = await client.worker.claimLaunch(parent.key, "worker-a");

  expect(claimed.job.state).toBe("running");

  await expect(client.worker.claimLaunch(parent.key, "worker-a")).rejects.toBeInstanceOf(
    ApiClientError,
  );

  // Worker A sets threadId and opens PR -> child becomes claimable.
  await client.worker.patchJob(parent.key, {
    threadId: "rex-tab-1",
    sessionLabel: "work:parent",
    baseBranch: "origin/main",
    prBaseBranch: "main",
    prUrl: "https://github.com/acme/app/pull/1",
    state: "done",
  });
  await client.worker.patchRun(claimed.run.id, {
    threadId: "rex-tab-1",
    endedAt: Date.now(),
    result: { status: "done" },
  });

  const claimedChild = await client.worker.claimLaunch(child.key, "worker-b");

  expect(claimedChild.stackParent?.id).toBe("parent");

  await client.worker.patchJob(child.key, {
    baseBranch: "origin/openmill/parent",
    prBaseBranch: "openmill/parent",
    prUrl: "https://github.com/acme/app/pull/2",
    state: "done",
  });

  // Cross-worker cancel of parent wakes Worker A's SSE stream with pendingAction: "cancel".
  const cancelRes = await client.jobs.cancel("parent", REPO_ID);

  expect(cancelRes).toEqual({
    state: "cancelled",
    workerId: "worker-a",
    workerName: "macbook",
    workerOnline: true,
    pendingInterrupt: true,
  });

  const cancelUpdate = await waitFor(() =>
    workerAEvents.find(
      (event) =>
        event.event === "update" &&
        event.data.jobs.some((job) => job.id === "parent" && job.pendingAction === "cancel"),
    ),
  );

  expect(cancelUpdate.data.jobs.find((job) => job.id === "parent")?.state).toBe("cancelled");

  // Worker A acknowledges cancel interrupt, then child cancels too so parent can be pruned.
  await client.worker.patchJob(parent.key, { pendingAction: null });
  await client.jobs.cancel("child", REPO_ID);

  const pruned = await client.jobs.prune({});

  expect(pruned.pendingCleanup.map((job) => job.id).toSorted()).toEqual(["child", "parent"]);

  const pruneUpdate = await waitFor(() =>
    workerAEvents.find(
      (event) =>
        event.event === "update" &&
        event.data.jobs.some((job) => job.id === "parent" && job.pendingAction === "prune"),
    ),
  );

  expect(pruneUpdate.data.jobs.find((job) => job.id === "parent")?.pendingAction).toBe("prune");

  // Owning workers complete prune via DELETE /worker/jobs/:key.
  await client.worker.deleteJob(parent.key, "worker-a");
  await client.worker.deleteJob(child.key, "worker-b");
  expect((await client.jobs.list({ all: "true" })).jobs).toEqual([]);

  // CLI /events received updates throughout.
  await waitFor(() =>
    jobEvents.find((event) => event.event === "update" && event.data.jobs.length === 0),
  );

  // Disconnect Worker A and verify presence drops from GET /status.
  abortA.abort();
  abortJobs.abort();
  await Promise.all([streamA, jobStream]);

  await waitFor(async () => {
    const status = await client.status();

    return status.workers.length === 0 ? true : undefined;
  });

  // Confirm presence is empty (sync check after waitFor above).
  const finalStatus = await client.status();

  expect(finalStatus.workers).toEqual([]);

  // Exercise suggest-id, addBatch, get (show), requeue, and adopt routes.
  const suggested = await client.jobs.suggestId({
    repoId: REPO_ID,
    target: { kind: "github", url: "https://github.com/acme/app/issues/42" },
    existingBranchIds: ["gh-42"],
  });

  expect(suggested).toEqual({ id: "gh-42-2" });

  const batch = await client.jobs.addBatch({
    workerId: "worker-a",
    workerName: "macbook",
    worktreesDir: "/worktrees/macbook",
    jobs: [
      {
        repoId: REPO_ID,
        repoPath: "/repos/macbook/app",
        target: { kind: "prompt", text: "batch one" },
        id: "b1",
        runner: "rex",
        agent: "codex",
      },
      {
        repoId: REPO_ID,
        repoPath: "/repos/macbook/app",
        target: { kind: "prompt", text: "batch two" },
        id: "b2",
        dependsOn: ["b1"],
        runner: "rex",
        agent: "codex",
      },
    ],
  });

  expect(batch.jobs.map((job) => job.id)).toEqual(["b1", "b2"]);

  const b1Key = (await client.worker.state("worker-a")).jobs.find((job) => job.id === "b1")!.key;

  await client.worker.claimLaunch(b1Key, "worker-a");
  await client.worker.patchJob(b1Key, { state: "failed" });
  expect(await client.jobs.requeue("b1", REPO_ID)).toEqual({ state: "queued" });

  const detail = await client.jobs.get("b1", REPO_ID);

  expect(detail).toMatchObject({
    id: "b1",
    repoId: REPO_ID,
    workerId: "worker-a",
    workerName: "macbook",
    state: "queued",
    pendingAction: null,
  });
  expect(detail.runs).toHaveLength(1);

  const adopted = await client.jobs.adopt({
    workerId: "worker-b",
    workerName: "linux-dev",
    repoId: REPO_ID,
    repoPath: "/repos/linux/app",
    branch: "feat/existing",
    worktreesDir: "/worktrees/linux",
    runner: "rex",
    agent: "claude",
    pr: {
      number: 88,
      url: "https://github.com/acme/app/pull/88",
      title: "Existing PR",
      baseRefName: "main",
    },
  });

  expect(adopted).toMatchObject({ id: "feat-existing", state: "done" });
}

describe("StateApp and StateClient", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it("works end-to-end via in-process createStateClient({ app })", async () => {
    const db: Db = openDb(":memory:");
    const events = createEventBus();
    const shutdown = new AbortController();
    const store = new StateStore({ db, events });
    const app = createStateApp(store, {
      events,
      version: "0.1.0-test",
      shutdown: shutdown.signal,
      onShutdown: () => shutdown.abort(),
    });

    cleanups.push(() => {
      shutdown.abort();
      db.close();
    });

    const client = createStateClient({ app });

    await runClientSuite(client);
    expect((await client.status()).version).toBe("0.1.0-test");

    // Malformed JSON returns 400 rather than 500.
    const badJson = await app.fetch(
      new Request("http://openmill/jobs", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{not json",
      }),
    );

    expect(badJson.status).toBe(400);

    // Mutations emitted after SSE response starts but before reading body are not dropped.
    const abortRace = new AbortController();
    const sseResponse = await app.fetch(
      new Request("http://openmill/worker/events?workerId=race-worker&workerName=race", {
        signal: abortRace.signal,
      }),
    );

    store.add({
      workerId: "race-worker",
      workerName: "race",
      repoId: REPO_ID,
      repoPath: "/repos/race/app",
      target: { kind: "prompt", text: "race job" },
      id: "race-job",
      runner: "rex",
      worktreePath: "/worktrees/race/race-job",
    });

    const reader = sseResponse.body!.getReader();
    const decoder = new TextDecoder();
    let text = "";

    try {
      await waitFor(async () => {
        const { done, value } = await reader.read();

        if (value) {
          text += decoder.decode(value, { stream: true });
        }

        if (text.includes('"race-job"') || done) {
          return text;
        }

        return undefined;
      });
    } finally {
      abortRace.abort();
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }

    expect(text).toContain("event: snapshot");
    expect(text).toContain("event: update");
    expect(text).toContain('"race-job"');
  });

  it("works end-to-end via Unix socket daemon and createStateClient({ socketPath })", async () => {
    const home = mkdtempSync(join(tmpdir(), "openmill-state-"));
    const running = await startStateServer({ version: "0.1.0-test", home });

    cleanups.push(async () => {
      await running.close();
      rmSync(home, { recursive: true, force: true });
    });

    expect(statSync(running.socketPath).mode & 0o777).toBe(0o600);

    const client = createStateClient({ socketPath: running.socketPath });

    await runClientSuite(client);

    // Sibling worker reports parent merged while Worker A is offline over Unix socket.
    await client.jobs.add({
      workerId: "worker-a",
      workerName: "macbook",
      repoId: REPO_ID,
      repoPath: "/repos/macbook/app",
      target: { kind: "prompt", text: "p" },
      id: "p",
      runner: "rex",
      worktreePath: "/worktrees/macbook/p",
    });
    await client.jobs.add({
      workerId: "worker-b",
      workerName: "linux-dev",
      repoId: REPO_ID,
      repoPath: "/repos/linux/app",
      target: { kind: "prompt", text: "c" },
      id: "c",
      dependsOn: ["p"],
      runner: "rex",
      worktreePath: "/worktrees/linux/c",
    });

    const pKey = (await client.worker.state("worker-a")).jobs.find((j) => j.id === "p")!.key;
    const cKey = (await client.worker.state("worker-b")).jobs.find((j) => j.id === "c")!.key;

    await client.worker.claimLaunch(pKey, "worker-a");
    await client.worker.patchJob(pKey, {
      state: "done",
      baseBranch: "origin/main",
      prBaseBranch: "main",
      prUrl: "https://github.com/acme/app/pull/77",
    });
    await client.worker.claimLaunch(cKey, "worker-b");
    await client.worker.patchJob(cKey, {
      state: "done",
      baseBranch: "origin/openmill/p",
      prBaseBranch: "openmill/p",
      prUrl: "https://github.com/acme/app/pull/78",
    });

    const observed = await client.worker.saveObservation(pKey, {
      workerId: "worker-b",
      prUrl: "https://github.com/acme/app/pull/77",
      polledAt: Date.now(),
      state: "MERGED",
      headSha: "deadbeef",
      checks: { state: "SUCCESS", checks: [] },
    });

    expect(observed.job.state).toBe("merged");

    const updatedB = await client.worker.state("worker-b");

    expect(updatedB.jobs.find((job) => job.id === "c")?.restack).toEqual({
      base: "main",
      cut: "deadbeef",
    });

    // POST /shutdown cleanly closes the daemon.
    await client.shutdown();
    await running.closed;
  });
});
