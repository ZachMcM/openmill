import type { Job } from "@openmill/db";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FastLane, type FastLaneOptions } from "./fast-lane.ts";
import { GitHubPause } from "./github-limits.ts";

function lane(pause: GitHubPause, check = vi.fn<FastLaneOptions["check"]>()): FastLane {
  return new FastLane({
    targets: () => [
      {
        job: { key: 1 } as Job,
        ref: { host: "github.com", owner: "acme", name: "app", number: 7 },
        headSha: undefined,
        statuses: false,
        dependents: false,
      },
    ],
    check,
    token: async () => "token",
    pause,
    log: () => {},
    debug: () => {},
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("FastLane", () => {
  it("sends nothing while the shared pause is active", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const check = vi.fn<FastLaneOptions["check"]>();
    const pause = new GitHubPause(() => {});

    vi.stubGlobal("fetch", fetch);
    pause.extend(Date.now() + 60_000, "low GraphQL budget");

    const fastLane = lane(pause, check);

    fastLane.start();
    await fastLane.close();

    expect(fetch).not.toHaveBeenCalled();
    expect(check).not.toHaveBeenCalled();
  });

  it("extends the shared pause on a REST rate limit without triggering a check", async () => {
    const check = vi.fn<FastLaneOptions["check"]>();
    const pause = new GitHubPause(() => {});

    vi.stubGlobal(
      "fetch",
      vi.fn<typeof globalThis.fetch>(
        async () => new Response("", { status: 429, headers: { "retry-after": "30" } }),
      ),
    );

    const fastLane = lane(pause, check);
    const before = Date.now();

    fastLane.start();
    await fastLane.close();

    expect(pause.active()).toBe(true);
    expect(pause.until).toBeGreaterThanOrEqual(before + 30_000);
    expect(check).not.toHaveBeenCalled();
  });
});
