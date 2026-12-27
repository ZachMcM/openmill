import { resolvePaths } from "@openmill/core";
import type { Db } from "@openmill/db";
import type { GitHub } from "../github/client.ts";
import type { Runner } from "../runner/types.ts";
import type { MillDeps } from "./context.ts";
import type { RefreshPr } from "./finish-run.ts";
import { createLaunchTracker } from "./launches.ts";

export const noRefresh: RefreshPr = async () => undefined;

async function unexpected(): Promise<never> {
  throw new Error("unexpected call");
}

export function makeRunner(overrides: Partial<Runner> = {}): Runner {
  return {
    displayName: "Test runner",
    ready: async () => ({ ok: true }),
    start: unexpected,
    send: unexpected,
    list: async () => [],
    show: async () => undefined,
    open: async () => ({}),
    ...overrides,
  };
}

type MillDepsOverrides = Partial<Omit<MillDeps, "db" | "github">> & {
  db: Db;
  github?: Partial<GitHub>;
};

export function makeMillDeps({ github, ...overrides }: MillDepsOverrides): MillDeps {
  return {
    paths: resolvePaths(),
    runners: { t3: makeRunner() },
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
    debug: () => {},
    onChange: () => {},
    onSchedule: () => {},
    ...overrides,
  };
}
