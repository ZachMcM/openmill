import { describe, expect, it } from "vitest";
import {
  DEFAULT_FEATURE_PROMPT,
  DEFAULT_FOLLOWUP_PROMPT,
  buildFeaturePrompt,
  buildFollowupPrompt,
  buildInteractivePrompt,
  buildRestackPrompt,
} from "./prompts.ts";

describe("prompts", () => {
  it("puts the target, branch, and PR base before the default feature instructions", () => {
    const prompt = buildFeaturePrompt({
      target: { kind: "linear", url: "https://linear.app/acme/issue/ACM-1" },
      branch: "openmill/acm-1",
      prBaseBranch: "main",
    });

    expect(prompt).toContain("Spec: the Linear issue at https://linear.app/acme/issue/ACM-1");
    expect(prompt).toContain("`openmill/acm-1`");
    expect(prompt).toContain("PR base: `main`");
    expect(prompt.indexOf("## Context")).toBeLessThan(prompt.indexOf("## Instructions"));
    expect(prompt).toContain(DEFAULT_FEATURE_PROMPT);
  });

  it("keeps the context when custom instructions replace the defaults", () => {
    const prompt = buildFeaturePrompt({
      target: { kind: "file", path: "/repo/.design-docs/a.md" },
      branch: "openmill/a",
      prBaseBranch: "develop",
      instructions: "Use Conventional Commits.",
    });

    expect(prompt).toContain("Spec: the file at /repo/.design-docs/a.md");
    expect(prompt).toContain("PR base: `develop`");
    expect(prompt).toContain("Use Conventional Commits.");
    expect(prompt).not.toContain(DEFAULT_FEATURE_PROMPT);
  });

  it("embeds a prompt target's text as the task", () => {
    const prompt = buildFeaturePrompt({
      target: { kind: "prompt", text: "Add a --json flag to ls.\n" },
      branch: "openmill/json",
      prBaseBranch: "main",
    });

    expect(prompt).toContain("Task:\n\nAdd a --json flag to ls.\n\n## Instructions");
    expect(prompt).not.toContain("Spec:");
  });

  it("lists follow-up threads, checks, and the push mode", () => {
    const input = {
      target: { kind: "file", path: "/repo/a.md" } as const,
      prUrl: "https://github.com/acme/app/pull/7",
      branch: "openmill/a",
      threads: ["PRRT_1", "PRRT_2"],
      checks: [],
      push: false,
    };
    const prompt = buildFollowupPrompt(input);

    expect(prompt).toContain("PR: https://github.com/acme/app/pull/7");
    expect(prompt).toContain("Review threads to address: PRRT_1, PRRT_2");
    expect(prompt).not.toContain("Failing checks");
    expect(prompt).toContain("don't push or reply");
    expect(prompt).toContain(DEFAULT_FOLLOWUP_PROMPT);
    expect(buildFollowupPrompt({ ...input, push: true })).toContain("Push mode: push your commits");
  });

  it("explains why a restack runs and how to push it", () => {
    const conflict = buildRestackPrompt({
      branch: "openmill/b",
      base: "main",
      cut: "abc123",
      baseSha: "def456",
      push: true,
    });

    expect(conflict).toContain("conflicts with main");
    expect(conflict).toContain("git rebase --onto origin/main abc123");
    expect(conflict).toContain("git push --force-with-lease origin openmill/b");
    expect(
      buildRestackPrompt({
        branch: "openmill/b",
        base: "main",
        cut: "abc",
        baseSha: null,
        push: false,
      }),
    ).toContain("parent PR merged");
  });

  it("leaves the autonomous PR loop out of interactive sessions", () => {
    const prompt = buildInteractivePrompt({
      target: { kind: "notion", url: "https://notion.so/spec" },
      branch: "openmill/c",
      prBaseBranch: "main",
    });

    expect(prompt).toContain("Spec: the Notion page at https://notion.so/spec");
    expect(prompt).toContain("The user drives this session.");
    expect(prompt).not.toContain("draft PR");
  });
});
