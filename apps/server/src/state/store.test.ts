import { conflictReason, diffObservation, jobsToStart, type SchedulableJob } from "@openmill/core";
import { openDb, type Db } from "@openmill/db";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createEventBus } from "../sys/events.ts";
import { StateApiError } from "./errors.ts";
import { StateStore } from "./store.ts";

const REPO_ID = "github.com/acme/widget";
const WORKER_A = { workerId: "worker-a", workerName: "mac-studio" };
const WORKER_B = { workerId: "worker-b", workerName: "linux-box" };

let db: Db;
let store: StateStore;
let changeCount: number;

beforeEach(() => {
  db = openDb(":memory:");
  changeCount = 0;

  const events = createEventBus();

  events.subscribe(() => {
    changeCount += 1;
  });
  store = new StateStore({ db, events });
});

afterEach(() => {
  db.close();
});

function addJob(
  id: string,
  worker = WORKER_A,
  overrides: Partial<Parameters<StateStore["add"]>[0]> = {},
) {
  return store.add({
    ...worker,
    repoId: REPO_ID,
    repoPath: `/repos/${worker.workerName}/widget`,
    target: { kind: "prompt", text: `implement ${id}` },
    id,
    runner: "rex",
    agent: "codex",
    worktreePath: `/worktrees/${worker.workerName}/${id}`,
    ...overrides,
  });
}

function keyOf(id: string, repoId = REPO_ID): number {
  return store.resolve(id, repoId).key;
}

function catchApiError(fn: () => unknown): StateApiError | undefined {
  try {
    fn();

    return undefined;
  } catch (error) {
    return error instanceof StateApiError ? error : undefined;
  }
}

describe("StateStore cross-worker DAG and readiness", () => {
  it("keeps child waiting until parent on another worker opens a PR, then lets child claim launch", () => {
    addJob("parent", WORKER_A);
    addJob("child", WORKER_B, { dependsOn: ["parent"] });

    const parentKey = keyOf("parent");
    const childKey = keyOf("child");

    // Child is queued, but cannot be claimed while parent has no PR.
    expect(store.resolve("child").state).toBe("queued");
    expect(catchApiError(() => store.claimLaunch(childKey, WORKER_B.workerId))?.status).toBe(409);

    // Worker B's snapshot includes its own job plus Worker A's upstream parent.
    const snapB = store.workerSnapshot(WORKER_B.workerId);

    expect(snapB.jobs.map((job) => job.id).toSorted()).toEqual(["child", "parent"]);
    expect(snapB.dependencies).toEqual([[childKey, parentKey]]);

    // Worker A claims parent, then fails without a PR -> child becomes blocked.
    const launchA = store.claimLaunch(parentKey, WORKER_A.workerId);

    expect(launchA.job.state).toBe("running");
    expect(launchA.run.kind).toBe("feature");
    expect(launchA.stackParent).toBeNull();

    store.patchJob(parentKey, {
      workerId: WORKER_A.workerId,
      state: "failed",
      blockedReason: null,
    });
    expect(store.resolve("child")).toMatchObject({
      state: "blocked",
      blockedReason: "dependency parent is failed",
    });

    // Worker A requeues and finishes parent with a PR -> child flips back to queued and is claimable.
    expect(store.requeue(store.resolve("parent"))).toBe("queued");
    expect(store.resolve("child")).toMatchObject({
      state: "queued",
      blockedReason: null,
    });

    store.claimLaunch(parentKey, WORKER_A.workerId);
    store.patchJob(parentKey, {
      workerId: WORKER_A.workerId,
      state: "done",
      baseBranch: "origin/main",
      prBaseBranch: "main",
      prUrl: "https://github.com/acme/widget/pull/10",
      prTitle: "Add parent",
    });

    const refreshedSnapB = store.workerSnapshot(WORKER_B.workerId);
    const graph = new Map(
      refreshedSnapB.jobs.map((job) => [
        job.id,
        refreshedSnapB.dependencies
          .filter(([jobKey]) => jobKey === job.key)
          .map(([, depKey]) => refreshedSnapB.jobs.find((other) => other.key === depKey)!.id),
      ]),
    );
    const schedulable = new Map<string, SchedulableJob>(
      refreshedSnapB.jobs.map((job) => [
        job.id,
        { id: job.id, state: job.state, blockedReason: job.blockedReason, prUrl: job.prUrl },
      ]),
    );

    expect(jobsToStart(graph, schedulable, 2)).toEqual(["child"]);

    const launchB = store.claimLaunch(childKey, WORKER_B.workerId);

    expect(launchB.job.state).toBe("running");
    expect(launchB.stackParent?.id).toBe("parent");
  });

  it("rejects dependency cycles across workers in add and addBatch", () => {
    addJob("a", WORKER_A);
    addJob("b", WORKER_B, { dependsOn: ["a"] });

    expect(catchApiError(() => addJob("a", WORKER_A, { dependsOn: ["b"] }))?.status).toBe(400);
    expect(
      catchApiError(() =>
        store.addBatch({
          ...WORKER_B,
          worktreesDir: "/worktrees/linux-box",
          jobs: [
            {
              repoId: REPO_ID,
              repoPath: "/repos/linux-box/widget",
              target: { kind: "prompt", text: "x" },
              id: "x",
              dependsOn: ["y"],
              runner: "rex",
            },
            {
              repoId: REPO_ID,
              repoPath: "/repos/linux-box/widget",
              target: { kind: "prompt", text: "y" },
              id: "y",
              dependsOn: ["x"],
              runner: "rex",
            },
          ],
        }),
      )?.status,
    ).toBe(400);
  });

  it("lets a sibling worker report parent merged while owner is offline, restacking and unblocking dependents", () => {
    addJob("parent", WORKER_A);
    addJob("stacked-child", WORKER_B, { dependsOn: ["parent"] });
    addJob("blocked-child", WORKER_B, { dependsOn: ["parent"] });

    const parentKey = keyOf("parent");
    const stackedKey = keyOf("stacked-child");

    // Parent opens a PR and stacked-child stacks on openmill/parent.
    store.claimLaunch(parentKey, WORKER_A.workerId);
    store.patchJob(parentKey, {
      state: "done",
      baseBranch: "origin/main",
      prBaseBranch: "main",
      prUrl: "https://github.com/acme/widget/pull/21",
    });

    store.claimLaunch(stackedKey, WORKER_B.workerId);
    store.patchJob(stackedKey, {
      state: "done",
      baseBranch: "origin/openmill/parent",
      prBaseBranch: "openmill/parent",
      prUrl: "https://github.com/acme/widget/pull/22",
    });
    // Simulate fast-lane conflict before merge observation arrived.
    store.patchJob(stackedKey, {
      state: "needs_input",
      blockedReason: conflictReason("openmill/parent"),
    });

    // Simulate parent briefly closed so blocked-child is blocked.
    store.saveObservation(parentKey, {
      workerId: WORKER_B.workerId,
      prUrl: "https://github.com/acme/widget/pull/21",
      polledAt: 1_765_000_000_000,
      state: "CLOSED",
      headSha: "sha-parent-1",
      checks: { state: null, checks: [] },
    });
    expect(store.resolve("parent").state).toBe("closed");
    expect(store.resolve("blocked-child")).toMatchObject({
      state: "blocked",
      blockedReason: "dependency parent is closed",
    });

    // Reopen then merge reported by Worker B while Worker A is offline.
    store.saveObservation(parentKey, {
      workerId: WORKER_B.workerId,
      prUrl: "https://github.com/acme/widget/pull/21",
      polledAt: 1_765_000_001_000,
      state: "OPEN",
      headSha: "sha-parent-1",
      checks: { state: null, checks: [] },
    });
    expect(store.resolve("parent").state).toBe("done");

    const saved = store.saveObservation(parentKey, {
      workerId: WORKER_B.workerId,
      prUrl: "https://github.com/acme/widget/pull/21",
      polledAt: 1_765_000_002_000,
      state: "MERGED",
      headSha: "sha-parent-final",
      checks: { state: "SUCCESS", checks: [] },
    });

    expect(saved.job.state).toBe("merged");
    expect(store.resolve("stacked-child")).toMatchObject({
      state: "done",
      blockedReason: null,
      restack: { base: "main", cut: "sha-parent-final" },
    });
    expect(store.resolve("blocked-child")).toMatchObject({
      state: "queued",
      blockedReason: null,
    });
  });

  it("propagates restack via parentMoved and preserves first cut", () => {
    addJob("parent", WORKER_A);
    addJob("child", WORKER_B, { dependsOn: ["parent"] });

    const parentKey = keyOf("parent");
    const childKey = keyOf("child");

    store.claimLaunch(parentKey, WORKER_A.workerId);
    store.patchJob(parentKey, {
      state: "done",
      baseBranch: "origin/main",
      prBaseBranch: "main",
      prUrl: "https://github.com/acme/widget/pull/30",
    });
    store.claimLaunch(childKey, WORKER_B.workerId);
    store.patchJob(childKey, {
      state: "done",
      baseBranch: "origin/openmill/parent",
      prBaseBranch: "openmill/parent",
      prUrl: "https://github.com/acme/widget/pull/31",
    });

    store.patchJob(parentKey, {
      parentMoved: { cut: "sha-1", targetSha: "sha-2" },
    });
    store.patchJob(parentKey, {
      parentMoved: { cut: "sha-2", targetSha: "sha-3" },
    });

    expect(store.resolve("child").restack).toEqual({
      base: "openmill/parent",
      cut: "sha-1",
      targetSha: "sha-3",
    });
  });
});

describe("StateStore atomic launch, cancel, requeue, prune, and worker ops", () => {
  it("prevents double-launch and rejects wrong workerId or pendingAction", () => {
    addJob("task", WORKER_A);

    const key = keyOf("task");

    expect(catchApiError(() => store.claimLaunch(key, WORKER_B.workerId))?.status).toBe(409);

    const first = store.claimLaunch(key, WORKER_A.workerId);

    expect(first.job.state).toBe("running");
    expect(first.run.id).toBeGreaterThan(0);

    // Second claim fails with 409 because job is already running.
    expect(catchApiError(() => store.claimLaunch(key, WORKER_A.workerId))?.status).toBe(409);
  });

  it("handles cancel, pendingAction, requeue with resume metadata, and two-phase prune", () => {
    addJob("active", WORKER_A);
    addJob("merged-job", WORKER_A);
    addJob("held-parent", WORKER_A);
    addJob("held-child", WORKER_B, { dependsOn: ["held-parent"] });

    const activeKey = keyOf("active");
    const mergedKey = keyOf("merged-job");
    const heldParentKey = keyOf("held-parent");

    const { run } = store.claimLaunch(activeKey, WORKER_A.workerId);

    store.patchJob(activeKey, { threadId: "rex-block-1", sessionLabel: "dev:active" });
    store.patchRun(run.id, { threadId: "rex-block-1", deliveredAt: 1_765_000_000_000 });

    const disconnectA = store.presence.connect(WORKER_A.workerId, WORKER_A.workerName);
    const cancelled = store.cancel(store.resolve("active"));

    expect(cancelled).toEqual({
      state: "cancelled",
      workerId: WORKER_A.workerId,
      workerName: WORKER_A.workerName,
      workerOnline: true,
      pendingInterrupt: true,
    });
    expect(store.resolve("active").pendingAction).toBe("cancel");
    expect(store.show(store.resolve("active")).runs[0]?.result).toEqual({ status: "cancelled" });
    disconnectA();

    // Finish merged-job and held-parent.
    store.claimLaunch(mergedKey, WORKER_A.workerId);
    store.patchJob(mergedKey, {
      state: "merged",
      prUrl: "https://github.com/acme/widget/pull/40",
    });
    store.claimLaunch(heldParentKey, WORKER_A.workerId);
    store.patchJob(heldParentKey, {
      state: "merged",
      prUrl: "https://github.com/acme/widget/pull/41",
    });

    // While active still has an unacknowledged cancel interrupt, prune and delete hold it back.
    const dryBeforeAck = store.prune({ dryRun: true });

    expect(dryBeforeAck.pruned.map((job) => job.id)).toEqual(["merged-job"]);
    expect(dryBeforeAck.held.map((job) => job.id)).toEqual(["held-parent"]);
    expect(catchApiError(() => store.deleteJob(activeKey, WORKER_A.workerId))?.status).toBe(409);

    const beforeAckUpdatedAt = store.resolve("active").updatedAt.getTime();

    store.patchJob(activeKey, { pendingAction: null });
    expect(store.resolve("active").updatedAt.getTime()).toBe(beforeAckUpdatedAt);

    const dry = store.prune({ dryRun: true });

    expect(dry.pruned.map((job) => job.id).toSorted()).toEqual(["active", "merged-job"]);
    expect(dry.held.map((job) => job.id)).toEqual(["held-parent"]);
    expect(dry.pendingCleanup).toEqual([]);

    const real = store.prune({ dryRun: false });

    expect(real.pruned.map((job) => job.id)).toEqual(["merged-job"]);
    expect(real.pendingCleanup.map((job) => job.id)).toEqual(["active"]);
    expect(real.held.map((job) => job.id)).toEqual(["held-parent"]);
    expect(store.resolve("active").pendingAction).toBe("prune");

    // Wrong worker cannot delete active; owning worker can.
    expect(catchApiError(() => store.deleteJob(activeKey, WORKER_B.workerId))?.status).toBe(409);
    expect(store.deleteJob(activeKey, WORKER_A.workerId)).toMatchObject({
      deleted: true,
      key: activeKey,
      revision: expect.any(Number),
    });
    expect(catchApiError(() => store.resolve("active"))?.status).toBe(404);
  });

  it("preserves nextRun resume metadata on requeue of failed followup runs", () => {
    addJob("fu", WORKER_A);

    const key = keyOf("fu");

    store.claimLaunch(key, WORKER_A.workerId);
    store.patchJob(key, {
      state: "done",
      threadId: "block-9",
      prUrl: "https://github.com/acme/widget/pull/99",
    });
    store.patchJob(key, {
      state: "queued",
      nextRun: {
        kind: "followup",
        trigger: { reviewId: "rev-1", threads: ["t1"], checks: [], headSha: "abc" },
        gate: "closed",
        startSha: "abc",
        resume: false,
      },
    });

    const second = store.claimLaunch(key, WORKER_A.workerId);

    expect(second.run.kind).toBe("followup");
    expect(second.resumed).toBe(false);

    store.patchJob(key, { state: "failed" });
    expect(store.requeue(store.resolve("fu"))).toBe("queued");

    const queued = store.resolve("fu");

    expect(queued.nextRun).toEqual({
      kind: "followup",
      trigger: { reviewId: "rev-1", threads: ["t1"], checks: [], headSha: "abc" },
      gate: "closed",
      startSha: "abc",
      resume: true,
    });

    const resumedLaunch = store.claimLaunch(key, WORKER_A.workerId);

    expect(resumedLaunch.resumed).toBe(true);
    expect(resumedLaunch.run.kind).toBe("followup");
  });

  it("supports suggestId, adopt with cross-worker duplicate guards, list filters, and force requeue", () => {
    expect(
      store.suggestId({
        repoId: REPO_ID,
        target: { kind: "github", url: "https://github.com/acme/widget/issues/7" },
        existingBranchIds: ["gh-7"],
      }),
    ).toBe("gh-7-2");

    const adopted = store.adopt({
      ...WORKER_A,
      repoId: REPO_ID,
      repoPath: "/repos/mac/widget",
      branch: "feat/auth",
      worktreesDir: "/worktrees/mac",
      runner: "rex",
      agent: "claude",
      pr: {
        number: 55,
        url: "https://github.com/acme/widget/pull/55",
        title: "Draft: Auth flow",
        baseRefName: "main",
      },
    });

    expect(adopted).toMatchObject({
      id: "feat-auth",
      state: "done",
      branch: "feat/auth",
      prBaseBranch: "main",
    });

    // Duplicate PR or branch from another worker is rejected.
    expect(
      catchApiError(() =>
        store.adopt({
          ...WORKER_B,
          repoId: REPO_ID,
          repoPath: "/repos/linux/widget",
          branch: "feat/auth",
          worktreesDir: "/worktrees/linux",
          runner: "rex",
          defaultBranch: "main",
        }),
      )?.status,
    ).toBe(409);

    // Adopting a child PR targeting feat/auth auto-infers dependency on feat-auth.
    const stackedAdopt = store.adopt({
      ...WORKER_B,
      repoId: REPO_ID,
      repoPath: "/repos/linux/widget",
      branch: "feat/auth-ui",
      worktreesDir: "/worktrees/linux",
      runner: "rex",
      pr: {
        number: 56,
        url: "https://github.com/acme/widget/pull/56",
        title: "Auth UI",
        baseRefName: "feat/auth",
      },
    });

    expect(stackedAdopt.dependsOn).toEqual(["feat-auth"]);

    const listedB = store.list({ workerId: WORKER_B.workerId });

    expect(listedB.jobs.map((job) => job.id)).toEqual(["feat-auth-ui"]);
    expect(listedB.jobs[0]?.dependsOn).toEqual(["feat-auth"]);

    // Cross-worker force requeue is rejected; owning worker force requeue resets the job.
    expect(catchApiError(() => addJob("feat-auth", WORKER_B, { force: true }))?.status).toBe(409);
    expect(store.resolve("feat-auth").workerId).toBe(WORKER_A.workerId);

    const forced = addJob("feat-auth", WORKER_A, { force: true });

    expect(forced.action).toBe("requeued");
    expect(store.resolve("feat-auth")).toMatchObject({
      state: "queued",
      workerId: WORKER_A.workerId,
      prUrl: null,
    });
    expect(changeCount).toBeGreaterThan(0);
  });

  it("drops cached observation on --force requeue and rejects delayed observations for the old PR", () => {
    addJob("replace", WORKER_A);

    const key = keyOf("replace");
    const oldPr = "https://github.com/acme/widget/pull/501";

    store.claimLaunch(key, WORKER_A.workerId);
    store.patchJob(key, { state: "done", prUrl: oldPr, prBaseBranch: "main" });
    store.saveObservation(key, {
      workerId: WORKER_A.workerId,
      prUrl: oldPr,
      polledAt: 1_765_000_000_000,
      state: "OPEN",
      headSha: "old-sha",
      checks: { state: "SUCCESS", checks: [] },
    });

    expect(store.workerSnapshot(WORKER_A.workerId).observations).toHaveLength(1);

    // Same-worker force requeue clears prUrl and deletes the old observation.
    addJob("replace", WORKER_A, { force: true });
    expect(store.workerSnapshot(WORKER_A.workerId).observations).toEqual([]);

    // Delayed MERGED observation from the old PR is rejected and does not finish the replacement.
    expect(
      catchApiError(() =>
        store.saveObservation(key, {
          workerId: WORKER_B.workerId,
          prUrl: oldPr,
          polledAt: 1_765_000_001_000,
          state: "MERGED",
          headSha: "old-sha",
          checks: { state: "SUCCESS", checks: [] },
        }),
      )?.status,
    ).toBe(409);
    expect(store.resolve("replace")).toMatchObject({ state: "queued", prUrl: null });
  });

  it("isolates dependency edges by repo when two repos share short job IDs", () => {
    const repoB = "github.com/acme/other";

    addJob("parent", WORKER_A, { repoId: REPO_ID });
    addJob("child", WORKER_A, { repoId: REPO_ID, dependsOn: ["parent"] });
    addJob("parent", WORKER_B, { repoId: repoB });
    addJob("child", WORKER_B, { repoId: repoB });

    // Repo A's child is waiting on repo A's parent, while repo B's independent child can claim.
    expect(
      catchApiError(() => store.claimLaunch(keyOf("child", REPO_ID), WORKER_A.workerId))?.status,
    ).toBe(409);
    expect(store.claimLaunch(keyOf("child", repoB), WORKER_B.workerId).job).toMatchObject({
      id: "child",
      repoId: repoB,
      state: "running",
    });
  });

  it("guards in-flight launch cancel and patchJob state preconditions", () => {
    addJob("inflight", WORKER_A);

    const key = keyOf("inflight");

    store.claimLaunch(key, WORKER_A.workerId);

    // Cancel while running even before threadId is attached sets pendingAction: "cancel".
    const cancelled = store.cancel(store.resolve("inflight"));

    expect(cancelled).toMatchObject({ state: "cancelled", pendingInterrupt: true });
    expect(store.resolve("inflight").pendingAction).toBe("cancel");

    // Attaching threadId to the cancelled job is rejected with 409.
    expect(
      catchApiError(() =>
        store.patchJob(key, {
          from: ["running"],
          threadId: "rex-late-tab",
          sessionLabel: "dev:inflight",
        }),
      )?.status,
    ).toBe(409);
    expect(catchApiError(() => store.patchJob(key, { threadId: "rex-late-tab" }))?.status).toBe(
      409,
    );
    expect(store.resolve("inflight").threadId).toBeNull();

    // Only clearing pendingAction: null is allowed on a cancelled job.
    store.patchJob(key, { pendingAction: null });
    expect(store.resolve("inflight").pendingAction).toBeNull();

    // `from` precondition also rejects stale state transitions on active jobs.
    addJob("guarded", WORKER_A);
    const guardedKey = keyOf("guarded");

    expect(
      catchApiError(() => store.patchJob(guardedKey, { from: ["running"], state: "done" }))?.status,
    ).toBe(409);
  });

  it("clears pendingAction: prune when a closed job reopens via observation or patch", () => {
    addJob("reopen-obs", WORKER_A);
    addJob("reopen-patch", WORKER_A);

    const obsKey = keyOf("reopen-obs");
    const patchKey = keyOf("reopen-patch");

    for (const [key, pr] of [
      [obsKey, "https://github.com/acme/widget/pull/201"],
      [patchKey, "https://github.com/acme/widget/pull/202"],
    ] as const) {
      store.claimLaunch(key, WORKER_A.workerId);
      store.patchJob(key, { state: "done", prUrl: pr });
      store.saveObservation(key, {
        workerId: WORKER_A.workerId,
        prUrl: pr,
        polledAt: 1_765_000_000_000,
        state: "CLOSED",
        headSha: "sha-1",
        checks: { state: null, checks: [] },
      });
    }

    const pruned = store.prune({});

    expect(pruned.pendingCleanup.map((job) => job.id).toSorted()).toEqual([
      "reopen-obs",
      "reopen-patch",
    ]);
    expect(store.resolve("reopen-obs").pendingAction).toBe("prune");
    expect(store.resolve("reopen-patch").pendingAction).toBe("prune");

    // Reopen via observation and via patchJob; both must clear pendingAction.
    store.saveObservation(obsKey, {
      workerId: WORKER_A.workerId,
      prUrl: "https://github.com/acme/widget/pull/201",
      polledAt: 1_765_000_001_000,
      state: "OPEN",
      headSha: "sha-1",
      checks: { state: null, checks: [] },
    });
    store.patchJob(patchKey, { state: "done" });

    expect(store.resolve("reopen-obs")).toMatchObject({ state: "done", pendingAction: null });
    expect(store.resolve("reopen-patch")).toMatchObject({ state: "done", pendingAction: null });

    // Reopened job can be queued and claimed again without hitting pendingAction conflict.
    store.patchJob(obsKey, { state: "queued" });
    expect(store.claimLaunch(obsKey, WORKER_A.workerId).job.state).toBe("running");
  });

  it("preserves owner headSha and checks when a sibling reports an OPEN observation", () => {
    addJob("parent", WORKER_A);

    const key = keyOf("parent");
    const prUrl = "https://github.com/acme/widget/pull/301";
    const passedChecks = {
      state: "SUCCESS",
      checks: [{ name: "ci", status: "COMPLETED", conclusion: "SUCCESS" }],
    };

    store.claimLaunch(key, WORKER_A.workerId);
    store.patchJob(key, { state: "done", prUrl });
    store.saveObservation(key, {
      workerId: WORKER_A.workerId,
      prUrl,
      polledAt: 1_765_000_000_000,
      state: "OPEN",
      headSha: "sha-1",
      checks: passedChecks,
    });

    // Sibling reports OPEN on a newer head with lightweight empty checks.
    const siblingSaved = store.saveObservation(key, {
      workerId: WORKER_B.workerId,
      prUrl,
      polledAt: 1_765_000_001_000,
      state: "OPEN",
      headSha: "sha-2",
      checks: { state: null, checks: [] },
    });

    expect(siblingSaved.observation.headSha).toBe("sha-1");
    expect(siblingSaved.observation.checks).toEqual(passedChecks);

    // Owner later polling sha-2 with failing checks still detects head_moved and checks_finished.
    const events = diffObservation(siblingSaved.observation, {
      ...siblingSaved.observation,
      headSha: "sha-2",
      checks: {
        state: "FAILURE",
        checks: [{ name: "ci", status: "COMPLETED", conclusion: "FAILURE" }],
      },
    });

    expect(events).toEqual(["head_moved", "checks_finished"]);
  });

  it("includes active re-adopted stacked parent in workerSnapshot when an older cancelled job shares the branch", () => {
    store.adopt({
      ...WORKER_A,
      repoId: REPO_ID,
      repoPath: "/repos/mac/widget",
      branch: "feat/shared",
      id: "old-parent",
      worktreesDir: "/worktrees/mac",
      runner: "rex",
      defaultBranch: "main",
    });
    store.cancel(store.resolve("old-parent"));

    store.adopt({
      ...WORKER_A,
      repoId: REPO_ID,
      repoPath: "/repos/mac/widget",
      branch: "feat/shared",
      id: "new-parent",
      worktreesDir: "/worktrees/mac",
      runner: "rex",
      pr: {
        number: 401,
        url: "https://github.com/acme/widget/pull/401",
        title: "New parent",
        baseRefName: "main",
      },
    });

    addJob("child", WORKER_B);
    const childKey = keyOf("child");

    store.claimLaunch(childKey, WORKER_B.workerId);
    store.patchJob(childKey, {
      state: "done",
      baseBranch: "origin/feat/shared",
      prBaseBranch: "feat/shared",
      prUrl: "https://github.com/acme/widget/pull/402",
    });

    const snapB = store.workerSnapshot(WORKER_B.workerId);

    expect(snapB.jobs.map((job) => job.id).toSorted()).toEqual(["child", "new-parent"]);
  });
});
