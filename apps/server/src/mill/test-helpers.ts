import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolvePaths } from "@openmill/core";
import type { Db } from "@openmill/db";
import type { GitHub } from "../github/client.ts";
import { validateRexSettings } from "../runner/rex/agents.ts";
import { validateT3Settings } from "../runner/t3.ts";
import type { Runner } from "../runner/types.ts";
import type { MillDeps } from "./context.ts";
import { createLaunchTracker } from "./launches.ts";

async function unexpected(): Promise<never> {
  throw new Error("unexpected call");
}

export function makeRunner(overrides: Partial<Runner> = {}): Runner {
  return {
    displayName: "Test runner",
    validateSettings: () => undefined,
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
    paths: resolvePaths(join(tmpdir(), "openmill-test-home")),
    runners: {
      t3: makeRunner({ validateSettings: validateT3Settings }),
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
    debug: () => {},
    onChange: () => {},
    onSchedule: () => {},
    ...overrides,
  };
}
