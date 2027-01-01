import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolvePaths } from "@openmill/core";
import type { Db } from "@openmill/db";
import type { GitHub } from "../github/client.ts";
import { validateRexSettings } from "../runner/rex/agents.ts";
import type { Runner } from "../runner/types.ts";
import { createStateApp } from "../state/app.ts";
import { createStateClient, type StateClient } from "../state/client.ts";
import { StateStore } from "../state/store.ts";
import { createEventBus } from "../sys/events.ts";
import { WorkerStateSync } from "../worker/state-sync.ts";
import type { MillDeps } from "./context.ts";
import { createLaunchTracker } from "./launches.ts";

export const TEST_WORKER_ID = "test-worker";

async function unexpected(): Promise<never> {
  throw new Error("unexpected call");
}

export function makeRunner(overrides: Partial<Runner> = {}): Runner {
  return {
    validateSettings: () => undefined,
    ready: async () => ({ ok: true }),
    start: unexpected,
    send: unexpected,
    show: unexpected,
    ...overrides,
  };
}

export function makeStateSync(
  db: Db,
  workerId = TEST_WORKER_ID,
  workerName = "test-host",
): { store: StateStore; stateClient: StateClient; state: WorkerStateSync } {
  const events = createEventBus();
  const shutdown = new AbortController();
  const store = new StateStore({ db, events });
  const app = createStateApp(store, {
    events,
    version: "0.0.0-test",
    shutdown: shutdown.signal,
    onShutdown: () => shutdown.abort(),
  });
  const stateClient = createStateClient({ app });
  const state = new WorkerStateSync({
    workerId,
    workerName: () => workerName,
  });

  state.attach(stateClient);
  state.applySnapshot(store.workerSnapshot(workerId));

  return { store, stateClient, state };
}

// For tests that schedule jobs, which the mill only does while connected.
export async function makeConnectedState(db: Db): Promise<WorkerStateSync> {
  const { state, stateClient } = makeStateSync(db);

  await state.connect(stateClient);

  return state;
}

type MillDepsOverrides = Partial<Omit<MillDeps, "state" | "github">> & {
  db: Db;
  state?: WorkerStateSync;
  github?: Partial<GitHub>;
};

export function makeMillDeps({
  db,
  github,
  state,
  workerId = TEST_WORKER_ID,
  ...overrides
}: MillDepsOverrides): MillDeps {
  const sync = state ?? makeStateSync(db, workerId).state;

  return {
    state: sync,
    paths: resolvePaths(join(tmpdir(), "openmill-test-home")),
    workerId,
    runners: {
      rex: makeRunner({ validateSettings: validateRexSettings }),
    },
    github: {
      findPr: async () => undefined,
      findOpenPr: unexpected,
      viewPr: unexpected,
      graphql: unexpected,
      graphqlResetAt: unexpected,
      editPrBase: unexpected,
      token: unexpected,
      ...github,
    },
    notifier: () => {},
    launches: createLaunchTracker(),
    log: () => {},
    onSchedule: () => {},
    ...overrides,
  };
}
