import type { Db, Job } from "@openmill/db";
import { describe, expect, it, vi } from "vitest";
import type { GitHub } from "./github.ts";
import fixture from "./pr-query.fixture.json" with { type: "json" };
import { PrWatcher } from "./watcher.ts";

const JOB = { key: 1, prUrl: "https://github.com/acme/app/pull/2", repoPath: "/repo" } as Job;

function watcher(graphql: GitHub["graphql"], log = vi.fn<(message: string) => void>()): PrWatcher {
  return new PrWatcher({
    db: {} as Db,
    github: { graphql } as GitHub,
    config: () => {
      throw new Error("config should not be read");
    },
    onChange: () => {},
    onMergeable: () => {},
    log,
    debug: () => {},
  });
}

describe("PrWatcher", () => {
  it("stops paginating once the GraphQL budget runs low and rejects refresh", async () => {
    const lowBudget = structuredClone(fixture);

    lowBudget.data.rateLimit.remaining = 100;
    lowBudget.data.rateLimit.resetAt = new Date(Date.now() + 60_000).toISOString();

    const graphql = vi.fn<GitHub["graphql"]>(async () => lowBudget);
    const log = vi.fn<(message: string) => void>();
    const prWatcher = watcher(graphql, log);

    await expect(prWatcher.refresh(JOB)).rejects.toThrow(/paused until/);
    expect(graphql).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("100 of 5000 GitHub GraphQL points"));

    await expect(prWatcher.refresh(JOB)).rejects.toThrow(/paused until/);
    expect(graphql).toHaveBeenCalledTimes(1);
  });
});
