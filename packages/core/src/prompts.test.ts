import { describe, expect, it } from "vitest";
import {
  buildFeaturePrompt,
  buildFollowupPrompt,
  buildInteractivePrompt,
  DEFAULT_FEATURE_PROMPT,
} from "./prompts.ts";

describe("GitHub issue prompts", () => {
  const target = {
    kind: "github" as const,
    url: "https://github.com/owner/repo/issues/123",
  };

  it("tells the agent to read the issue with gh in feature prompts even with custom instructions", () => {
    const prompt = buildFeaturePrompt({
      target,
      branch: "openmill/gh-123",
      prBaseBranch: "main",
      instructions: "Custom instructions.",
    });

    expect(prompt).toContain(
      "- Spec: the GitHub issue at https://github.com/owner/repo/issues/123. Read it with `gh issue view`.",
    );
    expect(prompt).toContain("Custom instructions.");
    expect(DEFAULT_FEATURE_PROMPT).toContain("read a GitHub issue with `gh issue view`");
  });

  it("includes the gh issue view hint in interactive and follow-up prompts", () => {
    const interactive = buildInteractivePrompt({
      target,
      branch: "openmill/gh-123",
      prBaseBranch: "main",
    });
    const followup = buildFollowupPrompt({
      target,
      prUrl: "https://github.com/owner/repo/pull/124",
      branch: "openmill/gh-123",
      threads: ["t1"],
      checks: [],
      push: true,
    });

    expect(interactive).toContain(
      "- Spec: the GitHub issue at https://github.com/owner/repo/issues/123. Read it with `gh issue view`.",
    );
    expect(followup).toContain(
      "- Spec: the GitHub issue at https://github.com/owner/repo/issues/123. Read it with `gh issue view`.",
    );
  });
});
