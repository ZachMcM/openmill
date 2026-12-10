import { describe, expect, it, vi } from "vitest";
import { DEFAULT_PAUSE, GitHubPause, classifyError, classifyResponse } from "./github-limits.ts";

const NOW = Date.parse("2026-12-09T12:00:00Z");

describe("classifyResponse", () => {
  it("treats an X-GitHub-SSO 403 as an SSO block and extracts the authorization URL", () => {
    const headers = new Headers({
      "x-github-sso": "required; url=https://github.com/orgs/acme/sso?authorization_request=abc",
      "x-ratelimit-remaining": "4999",
    });

    expect(classifyResponse(403, headers, "", NOW)).toEqual({
      kind: "sso",
      url: "https://github.com/orgs/acme/sso?authorization_request=abc",
    });
    expect(classifyResponse(403, new Headers({ "x-github-sso": "required" }), "", NOW)).toEqual({
      kind: "sso",
      url: undefined,
    });
  });

  it("pauses a primary limit until x-ratelimit-reset", () => {
    const reset = NOW / 1000 + 1800;
    const headers = new Headers({
      "x-ratelimit-remaining": "0",
      "x-ratelimit-reset": String(reset),
    });

    expect(classifyResponse(403, headers, "", NOW)).toEqual({
      kind: "primary",
      until: reset * 1000,
    });
    expect(classifyResponse(429, headers, "", NOW)).toEqual({
      kind: "primary",
      until: reset * 1000,
    });
  });

  it("falls back to the default pause when a primary limit has no future reset", () => {
    const headers = new Headers({ "x-ratelimit-remaining": "0", "x-ratelimit-reset": "100" });

    expect(classifyResponse(403, headers, "", NOW)).toEqual({
      kind: "primary",
      until: NOW + DEFAULT_PAUSE,
    });
  });

  it("honors retry-after on a secondary limit", () => {
    const headers = new Headers({ "retry-after": "30", "x-ratelimit-remaining": "4000" });

    expect(classifyResponse(403, headers, "", NOW)).toEqual({
      kind: "secondary",
      until: NOW + 30_000,
    });
  });

  it("uses the default pause for a 429 or a secondary-limit 403 without retry-after", () => {
    const secondary = { kind: "secondary", until: NOW + DEFAULT_PAUSE };

    expect(classifyResponse(429, new Headers(), "", NOW)).toEqual(secondary);
    expect(
      classifyResponse(
        403,
        new Headers(),
        '{"message":"You have exceeded a secondary rate limit."}',
        NOW,
      ),
    ).toEqual(secondary);
  });

  it("does not treat other 403s as rate limits", () => {
    const headers = new Headers({ "x-ratelimit-remaining": "4999" });

    expect(
      classifyResponse(403, headers, '{"message":"Resource not accessible by integration"}', NOW),
    ).toEqual({ kind: "forbidden" });
  });
});

describe("classifyError", () => {
  it("recognizes SAML SSO errors from gh and extracts the authorization URL", () => {
    expect(
      classifyError(
        "gh api graphql failed: GraphQL: Resource protected by organization SAML enforcement. You must grant your OAuth token access to this organization.",
      ),
    ).toEqual({ kind: "sso", url: undefined });
    expect(
      classifyError(
        "gh api graphql failed: Authorize in your web browser: https://github.com/orgs/acme/sso?authorization_request=abc",
      ),
    ).toEqual({ kind: "sso", url: "https://github.com/orgs/acme/sso?authorization_request=abc" });
  });

  it("separates primary from secondary and 429 limits", () => {
    expect(
      classifyError("gh api graphql failed: GraphQL: API rate limit exceeded for user ID 1."),
    ).toEqual({ kind: "primary" });
    expect(
      classifyError(
        "gh api graphql failed: HTTP 403: You have exceeded a secondary rate limit. Please wait a few minutes before you try again.",
      ),
    ).toEqual({ kind: "secondary" });
    expect(
      classifyError(
        "gh api graphql failed: You have triggered an abuse detection mechanism. Please wait a few minutes.",
      ),
    ).toEqual({ kind: "secondary" });
    expect(classifyError("gh api graphql failed: HTTP 429: Too Many Requests")).toEqual({
      kind: "secondary",
    });
  });

  it("ignores unrelated errors", () => {
    expect(
      classifyError("gh api graphql failed: GraphQL: Could not resolve to a Repository"),
    ).toBeUndefined();
    expect(
      classifyError(
        "gh api graphql failed: GraphQL: Could not resolve to a PullRequest with the number of 429.",
      ),
    ).toBeUndefined();
  });
});

describe("GitHubPause", () => {
  it("keeps the latest deadline and logs once per pause", () => {
    const log = vi.fn<(message: string) => void>();
    const pause = new GitHubPause(log);
    const now = Date.now();

    pause.extend(now + 60_000, "secondary");
    pause.extend(now + 30_000, "shorter");
    pause.extend(now + 3_600_000, "primary");

    expect(pause.until).toBe(now + 3_600_000);
    expect(pause.active(now + 3_599_999)).toBe(true);
    expect(pause.active(now + 3_600_000)).toBe(false);
    expect(log).toHaveBeenCalledTimes(1);
  });

  it("ignores a deadline that has already passed", () => {
    const log = vi.fn<(message: string) => void>();
    const pause = new GitHubPause(log);

    pause.extend(Date.now() - 1_000, "stale reset");

    expect(pause.active()).toBe(false);
    expect(log).not.toHaveBeenCalled();
  });
});
