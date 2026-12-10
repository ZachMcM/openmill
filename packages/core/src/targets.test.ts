import { describe, expect, it } from "vitest";
import { parseTarget, targetToPromptTarget, validateJobId } from "./targets.ts";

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
        target: { kind: "jira", url: "https://acme.atlassian.net/browse/PLAT-889" },
      },
    });
  });

  it("parses Notion URLs across notion.so and *.notion.site and requires --id", () => {
    expect(parseTarget({ target: "https://www.notion.so/acme/Auth-Spec-abc123" })).toMatchObject({
      ok: false,
    });

    expect(
      parseTarget({ target: "https://acme.notion.site/Auth-Spec-abc123", id: "auth-spec" }),
    ).toEqual({
      ok: true,
      value: {
        id: "auth-spec",
        target: { kind: "notion", url: "https://acme.notion.site/Auth-Spec-abc123" },
      },
    });

    expect(parseTarget({ target: "https://notion.so/Auth-Spec-abc123", id: "auth" })).toEqual({
      ok: true,
      value: {
        id: "auth",
        target: { kind: "notion", url: "https://notion.so/Auth-Spec-abc123" },
      },
    });

    expect(
      parseTarget({ target: "https://.notion.site/Auth-Spec-abc123", id: "auth" }),
    ).toMatchObject({
      ok: false,
    });
  });

  it("rejects unsupported http and https URLs", () => {
    expect(parseTarget({ target: "https://github.com/org/repo/issues/12" })).toEqual({
      ok: false,
      error: expect.stringMatching(/Linear, Jira, and Notion/i),
    });
  });

  it("derives sanitized IDs from local file paths and supports --id override", () => {
    expect(parseTarget({ target: "docs/01_OAuth Login (v2).md" })).toEqual({
      ok: true,
      value: {
        id: "01-oauth-login-v2",
        target: { kind: "file", path: "docs/01_OAuth Login (v2).md" },
      },
    });

    expect(parseTarget({ target: "docs\\specs\\auth.spec.md" })).toEqual({
      ok: true,
      value: {
        id: "auth-spec",
        target: { kind: "file", path: "docs\\specs\\auth.spec.md" },
      },
    });

    expect(parseTarget({ target: "docs/---.md" })).toMatchObject({ ok: false });
    expect(parseTarget({ target: "docs/---.md", id: "custom" })).toEqual({
      ok: true,
      value: {
        id: "custom",
        target: { kind: "file", path: "docs/---.md" },
      },
    });
  });

  it("parses inline prompts with --id and rejects empty prompts or missing --id", () => {
    expect(parseTarget({ prompt: "Add rate limiting" })).toMatchObject({ ok: false });
    expect(parseTarget({ prompt: "   ", id: "rate-limit" })).toMatchObject({ ok: false });
    expect(parseTarget({ prompt: "  Add rate limiting  ", id: "rate-limit" })).toEqual({
      ok: true,
      value: {
        id: "rate-limit",
        target: { kind: "prompt", text: "Add rate limiting" },
      },
    });
  });

  it("handles --interactive bare and paired with every target kind", () => {
    expect(parseTarget({ interactive: true })).toMatchObject({ ok: false });
    expect(parseTarget({ interactive: true, id: "billing-migration" })).toEqual({
      ok: true,
      value: {
        id: "billing-migration",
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
        target: { kind: "jira", url: "https://acme.atlassian.net/browse/PLAT-889" },
      },
    });

    expect(parseTarget({ target: "docs/auth.md", interactive: true })).toEqual({
      ok: true,
      value: {
        id: "auth",
        target: { kind: "file", path: "docs/auth.md" },
      },
    });

    expect(
      parseTarget({ target: "https://www.notion.so/acme/Spec-1", interactive: true }),
    ).toMatchObject({ ok: false });
    expect(parseTarget({ prompt: "Explore auth", interactive: true })).toMatchObject({ ok: false });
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

describe("targetToPromptTarget", () => {
  it("returns undefined for none and preserves all other targets", () => {
    expect(targetToPromptTarget({ kind: "none" })).toBeUndefined();
    expect(targetToPromptTarget({ kind: "file", path: "/a.md" })).toEqual({
      kind: "file",
      path: "/a.md",
    });
    expect(targetToPromptTarget({ kind: "prompt", text: "Fix bug" })).toEqual({
      kind: "prompt",
      text: "Fix bug",
    });
  });
});
