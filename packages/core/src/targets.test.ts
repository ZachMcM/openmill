import { describe, expect, it } from "vitest";
import {
  fallbackIdPrefix,
  nextAvailableId,
  parseTarget,
  slugify,
  targetToPromptTarget,
  validateJobId,
} from "./targets.ts";

describe("validateJobId", () => {
  it("accepts valid branch-safe job IDs and trims surrounding whitespace", () => {
    expect(validateJobId("eng-142")).toEqual({ ok: true, value: "eng-142" });
    expect(validateJobId(" _v1.2-beta ")).toEqual({ ok: true, value: "_v1.2-beta" });
  });

  it("rejects empty or git-unsafe job IDs", () => {
    for (const invalid of [
      "",
      "   ",
      "foo/bar",
      "foo bar",
      "a..b",
      ".hidden",
      "-flag",
      "trailing.",
      "branch.lock",
    ]) {
      expect(validateJobId(invalid)).toMatchObject({ ok: false });
    }
  });
});

describe("slugify", () => {
  it("drops stop words and prompt starters and caps word count", () => {
    expect(slugify("Add rate limiting to the upload API")).toBe("add-rate-limiting-upload");
    expect(slugify("Can you please fix the login redirect loop on Safari?")).toBe(
      "fix-login-redirect-loop",
    );
  });

  it("uses only the first non-empty line and strips leading markdown markers", () => {
    expect(slugify("\n  ## Refactor auth middleware\n\nSecond line with details")).toBe(
      "refactor-auth-middleware",
    );
    expect(slugify("- Fix webhook retry backoff\n- Add tests")).toBe("fix-webhook-retry-backoff");
  });

  it("falls back to unfiltered tokens when every word is a stop word", () => {
    expect(slugify("Can you do this?")).toBe("can-you-do-this");
  });

  it("returns undefined for empty, punctuation-only, or non-ASCII text", () => {
    expect(slugify("")).toBeUndefined();
    expect(slugify("   \n  ")).toBeUndefined();
    expect(slugify("🎉🔥🚀")).toBeUndefined();
    expect(slugify("上传接口添加限流")).toBeUndefined();
    expect(slugify("---")).toBeUndefined();
  });

  it("enforces maxLength without splitting mid-word unless the first word exceeds it", () => {
    expect(slugify("internationalization localization accessibility", { maxLength: 25 })).toBe(
      "internationalization",
    );
    expect(slugify("abcdefghijklmnopqrstuvwxyz", { maxLength: 10 })).toBe("abcdefghij");
  });
});

describe("nextAvailableId", () => {
  it("returns base when free and walks -2, -3, ... when taken", () => {
    expect(nextAvailableId("add-rate-limiting", new Set())).toBe("add-rate-limiting");
    expect(nextAvailableId("add-rate-limiting", new Set(["add-rate-limiting"]))).toBe(
      "add-rate-limiting-2",
    );
    expect(
      nextAvailableId(
        "add-rate-limiting",
        new Set(["add-rate-limiting", "add-rate-limiting-2", "add-rate-limiting-3"]),
      ),
    ).toBe("add-rate-limiting-4");
  });
});

describe("parseTarget", () => {
  it("parses Linear URLs and derives lowercase issue keys", () => {
    expect(
      parseTarget({
        target: "https://linear.app/acme/issue/ENG-142/oauth-login?tab=activity#top",
      }),
    ).toEqual({
      ok: true,
      value: {
        id: "eng-142",
        idSource: "derived",
        target: {
          kind: "linear",
          url: "https://linear.app/acme/issue/ENG-142/oauth-login?tab=activity#top",
        },
      },
    });
  });

  it("allows --id override on Linear URLs and rejects non-issue Linear URLs", () => {
    expect(
      parseTarget({
        target: "https://linear.app/acme/issue/ENG-142",
        id: "custom-oauth",
      }),
    ).toEqual({
      ok: true,
      value: {
        id: "custom-oauth",
        idSource: "explicit",
        target: { kind: "linear", url: "https://linear.app/acme/issue/ENG-142" },
      },
    });

    expect(parseTarget({ target: "https://linear.app/acme/projects/all" })).toMatchObject({
      ok: false,
    });
  });

  it("parses Jira /browse/ and selectedIssue URLs", () => {
    expect(
      parseTarget({
        target: "https://acme.atlassian.net/browse/PLAT-889",
      }),
    ).toEqual({
      ok: true,
      value: {
        id: "plat-889",
        idSource: "derived",
        target: { kind: "jira", url: "https://acme.atlassian.net/browse/PLAT-889" },
      },
    });

    expect(
      parseTarget({
        target:
          "https://acme.atlassian.net/jira/software/projects/PLAT/boards/4?selectedIssue=PLAT_2-42",
      }),
    ).toEqual({
      ok: true,
      value: {
        id: "plat_2-42",
        idSource: "derived",
        target: {
          kind: "jira",
          url: "https://acme.atlassian.net/jira/software/projects/PLAT/boards/4?selectedIssue=PLAT_2-42",
        },
      },
    });
  });

  it("allows --id override on Jira URLs", () => {
    expect(
      parseTarget({
        target: "https://acme.atlassian.net/browse/PLAT-889",
        id: "billing-fix",
      }),
    ).toEqual({
      ok: true,
      value: {
        id: "billing-fix",
        idSource: "explicit",
        target: { kind: "jira", url: "https://acme.atlassian.net/browse/PLAT-889" },
      },
    });
  });

  it("parses Notion URLs across notion.so and *.notion.site and derives slugs", () => {
    expect(
      parseTarget({
        target: "https://www.notion.so/acme/Upload-Rate-Limits-1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d",
      }),
    ).toEqual({
      ok: true,
      value: {
        id: "upload-rate-limits",
        idSource: "derived",
        target: {
          kind: "notion",
          url: "https://www.notion.so/acme/Upload-Rate-Limits-1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d",
        },
      },
    });

    expect(
      parseTarget({
        target: "https://www.notion.so/acme/1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d",
      }),
    ).toEqual({
      ok: true,
      value: {
        id: undefined,
        idSource: "derived",
        target: {
          kind: "notion",
          url: "https://www.notion.so/acme/1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d",
        },
      },
    });

    expect(
      parseTarget({ target: "https://acme.notion.site/Auth-Spec-abc123", id: "auth-spec" }),
    ).toEqual({
      ok: true,
      value: {
        id: "auth-spec",
        idSource: "explicit",
        target: { kind: "notion", url: "https://acme.notion.site/Auth-Spec-abc123" },
      },
    });

    expect(parseTarget({ target: "https://notion.so/Auth-Spec-abc123", id: "auth" })).toEqual({
      ok: true,
      value: {
        id: "auth",
        idSource: "explicit",
        target: { kind: "notion", url: "https://notion.so/Auth-Spec-abc123" },
      },
    });

    expect(
      parseTarget({ target: "https://.notion.site/Auth-Spec-abc123", id: "auth" }),
    ).toMatchObject({
      ok: false,
    });
  });

  it("parses GitHub issue URLs across github.com and *.ghe.com and derives gh-<number> IDs", () => {
    expect(
      parseTarget({
        target: "https://github.com/owner/repo/issues/123",
      }),
    ).toEqual({
      ok: true,
      value: {
        id: "gh-123",
        idSource: "derived",
        target: { kind: "github", url: "https://github.com/owner/repo/issues/123" },
      },
    });

    expect(
      parseTarget({
        target: "https://www.github.com/owner/repo/issues/42/?tab=comments#issuecomment-99",
      }),
    ).toEqual({
      ok: true,
      value: {
        id: "gh-42",
        idSource: "derived",
        target: {
          kind: "github",
          url: "https://www.github.com/owner/repo/issues/42/?tab=comments#issuecomment-99",
        },
      },
    });

    expect(
      parseTarget({
        target: "https://acme.ghe.com/platform/api/issues/7",
      }),
    ).toEqual({
      ok: true,
      value: {
        id: "gh-7",
        idSource: "derived",
        target: { kind: "github", url: "https://acme.ghe.com/platform/api/issues/7" },
      },
    });
  });

  it("allows --id override on GitHub URLs and rejects non-issue GitHub URLs", () => {
    expect(
      parseTarget({
        target: "https://github.com/owner/repo/issues/123",
        id: "fix-login",
      }),
    ).toEqual({
      ok: true,
      value: {
        id: "fix-login",
        idSource: "explicit",
        target: { kind: "github", url: "https://github.com/owner/repo/issues/123" },
      },
    });

    for (const invalid of [
      "https://github.com/owner/repo/pull/123",
      "https://github.com/owner/repo/issues",
      "https://github.com/owner/repo/issues/new",
      "https://github.com/owner/repo/issues/0",
      "https://github.com/owner/repo/issues/123/extra",
      "https://github.com/owner/repo",
      "https://acme.ghe.com/owner/repo/pull/12",
      "https://.ghe.com/owner/repo/issues/12",
    ]) {
      expect(parseTarget({ target: invalid })).toMatchObject({ ok: false });
    }
  });

  it("rejects unsupported http and https URLs", () => {
    expect(parseTarget({ target: "https://example.com/org/repo/issues/12" })).toEqual({
      ok: false,
      error: expect.stringMatching(/GitHub, Linear, Jira, and Notion/i),
    });
  });

  it("derives sanitized IDs from local file paths and supports --id override", () => {
    expect(parseTarget({ target: "docs/01_OAuth Login (v2).md" })).toEqual({
      ok: true,
      value: {
        id: "01-oauth-login-v2",
        idSource: "derived",
        target: { kind: "file", path: "docs/01_OAuth Login (v2).md" },
      },
    });

    expect(parseTarget({ target: "docs\\specs\\auth.spec.md" })).toEqual({
      ok: true,
      value: {
        id: "auth-spec",
        idSource: "derived",
        target: { kind: "file", path: "docs\\specs\\auth.spec.md" },
      },
    });

    expect(parseTarget({ target: "docs/---.md" })).toEqual({
      ok: true,
      value: {
        id: undefined,
        idSource: "derived",
        target: { kind: "file", path: "docs/---.md" },
      },
    });

    expect(parseTarget({ target: "docs/---.md", id: "custom" })).toEqual({
      ok: true,
      value: {
        id: "custom",
        idSource: "explicit",
        target: { kind: "file", path: "docs/---.md" },
      },
    });

    expect(
      parseTarget({
        target:
          "docs/very-long-specification-filename-that-should-be-capped-for-git-branch-names.md",
      }),
    ).toEqual({
      ok: true,
      value: {
        id: "very-long-specification-filename-that-should-be",
        idSource: "derived",
        target: {
          kind: "file",
          path: "docs/very-long-specification-filename-that-should-be-capped-for-git-branch-names.md",
        },
      },
    });
  });

  it("derives slugs for inline prompts and supports --id override", () => {
    expect(parseTarget({ prompt: "Add rate limiting to the upload API" })).toEqual({
      ok: true,
      value: {
        id: "add-rate-limiting-upload",
        idSource: "derived",
        target: { kind: "prompt", text: "Add rate limiting to the upload API" },
      },
    });

    expect(parseTarget({ prompt: "🎉🎉🎉" })).toEqual({
      ok: true,
      value: {
        id: undefined,
        idSource: "derived",
        target: { kind: "prompt", text: "🎉🎉🎉" },
      },
    });

    expect(parseTarget({ prompt: "   ", id: "rate-limit" })).toMatchObject({ ok: false });
    expect(parseTarget({ prompt: "  Add rate limiting  ", id: "rate-limit" })).toEqual({
      ok: true,
      value: {
        id: "rate-limit",
        idSource: "explicit",
        target: { kind: "prompt", text: "Add rate limiting" },
      },
    });
  });

  it("handles --interactive bare and paired with every target kind", () => {
    expect(parseTarget({ interactive: true })).toEqual({
      ok: true,
      value: {
        id: undefined,
        idSource: "derived",
        target: { kind: "none" },
      },
    });
    expect(parseTarget({ interactive: true, id: "billing-migration" })).toEqual({
      ok: true,
      value: {
        id: "billing-migration",
        idSource: "explicit",
        target: { kind: "none" },
      },
    });

    expect(
      parseTarget({
        target: "https://linear.app/acme/issue/ENG-142/oauth",
        interactive: true,
      }),
    ).toEqual({
      ok: true,
      value: {
        id: "eng-142",
        idSource: "derived",
        target: { kind: "linear", url: "https://linear.app/acme/issue/ENG-142/oauth" },
      },
    });

    expect(
      parseTarget({
        target: "https://acme.atlassian.net/browse/PLAT-889",
        interactive: true,
      }),
    ).toEqual({
      ok: true,
      value: {
        id: "plat-889",
        idSource: "derived",
        target: { kind: "jira", url: "https://acme.atlassian.net/browse/PLAT-889" },
      },
    });

    expect(parseTarget({ target: "docs/auth.md", interactive: true })).toEqual({
      ok: true,
      value: {
        id: "auth",
        idSource: "derived",
        target: { kind: "file", path: "docs/auth.md" },
      },
    });

    expect(
      parseTarget({
        target: "https://www.notion.so/acme/Spec-1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d",
        interactive: true,
      }),
    ).toEqual({
      ok: true,
      value: {
        id: "spec",
        idSource: "derived",
        target: {
          kind: "notion",
          url: "https://www.notion.so/acme/Spec-1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d",
        },
      },
    });

    expect(
      parseTarget({
        target: "https://github.com/owner/repo/issues/123",
        interactive: true,
      }),
    ).toEqual({
      ok: true,
      value: {
        id: "gh-123",
        idSource: "derived",
        target: { kind: "github", url: "https://github.com/owner/repo/issues/123" },
      },
    });

    expect(parseTarget({ prompt: "Explore auth", interactive: true })).toEqual({
      ok: true,
      value: {
        id: "explore-auth",
        idSource: "derived",
        target: { kind: "prompt", text: "Explore auth" },
      },
    });
  });

  it("rejects passing both target and prompt, or passing neither without --interactive", () => {
    expect(parseTarget({ target: "docs/auth.md", prompt: "Do stuff", id: "auth" })).toMatchObject({
      ok: false,
    });
    expect(parseTarget({})).toMatchObject({ ok: false });
  });

  it("rejects invalid --id overrides", () => {
    expect(parseTarget({ target: "docs/auth.md", id: "bad/id" })).toMatchObject({ ok: false });
    expect(parseTarget({ interactive: true, id: "foo.lock" })).toMatchObject({ ok: false });
  });
});

describe("fallbackIdPrefix", () => {
  it("maps each target kind to its fallback prefix", () => {
    expect(fallbackIdPrefix("none")).toBe("session");
    expect(fallbackIdPrefix("prompt")).toBe("prompt");
    expect(fallbackIdPrefix("notion")).toBe("notion");
    expect(fallbackIdPrefix("file")).toBe("file");
    expect(fallbackIdPrefix("github")).toBe("job");
  });
});

describe("targetToPromptTarget", () => {
  it("returns undefined for none and preserves all other targets", () => {
    expect(targetToPromptTarget({ kind: "none" })).toBeUndefined();
    expect(targetToPromptTarget({ kind: "file", path: "/a.md" })).toEqual({
      kind: "file",
      path: "/a.md",
    });
    expect(
      targetToPromptTarget({ kind: "github", url: "https://github.com/owner/repo/issues/123" }),
    ).toEqual({
      kind: "github",
      url: "https://github.com/owner/repo/issues/123",
    });
    expect(targetToPromptTarget({ kind: "prompt", text: "Fix bug" })).toEqual({
      kind: "prompt",
      text: "Fix bug",
    });
  });
});
