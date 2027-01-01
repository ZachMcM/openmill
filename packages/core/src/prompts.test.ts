import { describe, expect, it } from "vitest";
import {
  DEFAULT_FEATURE_PROMPT,
  buildFeaturePrompt,
  buildFollowupPrompt,
  buildInteractivePrompt,
  buildRestackPrompt,
  buildTakeoverPrompt,
} from "./prompts.ts";

const base = {
  branch: "openmill/example",
  prBaseBranch: "main",
};

describe("buildFeaturePrompt", () => {
  it("puts filesystem read rules in Context for file targets", () => {
    const prompt = buildFeaturePrompt({
      ...base,
      target: { kind: "file", path: "/repo/docs/auth.md" },
    });

    expect(prompt).toContain(
      "- Spec: the file at `/repo/docs/auth.md`. Read it from the local filesystem. Don't edit or commit design docs.",
    );
    expect(prompt).not.toMatch(/\bMCP\b/i);
    expect(prompt).toContain(DEFAULT_FEATURE_PROMPT);
  });

  it.each([
    ["linear", "Linear issue", "https://linear.app/acme/issue/ENG-142/oauth-login"],
    ["jira", "Jira issue", "https://acme.atlassian.net/browse/PLAT-889"],
    ["notion", "Notion page", "https://www.notion.so/acme/Auth-Spec-123"],
  ] as const)("puts MCP read rules in Context for %s targets", (kind, label, url) => {
    const prompt = buildFeaturePrompt({
      ...base,
      target: { kind, url },
    });

    expect(prompt).toContain(
      `- Spec: the ${label} at ${url}. Read it through the configured MCP server.`,
    );
    expect(prompt).not.toMatch(/local filesystem|design docs/i);
    expect(prompt).toContain(DEFAULT_FEATURE_PROMPT);
  });

  it("omits spec, design doc, and MCP wording for inline prompt targets", () => {
    const prompt = buildFeaturePrompt({
      ...base,
      target: { kind: "prompt", text: "  Add a health check endpoint  " },
    });

    expect(prompt).toContain("\n\nTask:\n\nAdd a health check endpoint\n\n## Instructions");
    expect(prompt).toContain(
      "Inspect the codebase before making changes. When details are left open, choose a clean design that fits existing conventions.",
    );
    expect(prompt).not.toMatch(/\bspecs?\b|design docs|\bMCP\b/i);
  });

  it("keeps target fetch rules in Context when feature instructions are overridden", () => {
    const prompt = buildFeaturePrompt({
      ...base,
      target: { kind: "linear", url: "https://linear.app/acme/issue/ENG-142" },
      instructions: "Run pnpm check before committing.",
    });

    expect(prompt).toContain("Read it through the configured MCP server.");
    expect(prompt).toContain("## Instructions\n\nRun pnpm check before committing.\n");
  });
});

describe("buildInteractivePrompt", () => {
  it("refers to the task and omits spec, design doc, and MCP wording for inline prompt targets", () => {
    const prompt = buildInteractivePrompt({
      ...base,
      target: { kind: "prompt", text: "Investigate flaky tests" },
    });

    expect(prompt).toContain("\n\nTask:\n\nInvestigate flaky tests\n\n## Instructions");
    expect(prompt).toContain(
      "Read the repository's guidance and the task, then wait for the user to tell you what to do. The user drives this session.",
    );
    expect(prompt).not.toMatch(/\bspecs?\b|design docs|\bMCP\b/i);
  });

  it("refers to the spec and includes target fetch rules for file and ticket targets", () => {
    const filePrompt = buildInteractivePrompt({
      ...base,
      target: { kind: "file", path: "/repo/docs/spec.md" },
    });
    const linearPrompt = buildInteractivePrompt({
      ...base,
      target: { kind: "linear", url: "https://linear.app/acme/issue/ENG-142" },
    });

    expect(filePrompt).toContain(
      "- Spec: the file at `/repo/docs/spec.md`. Read it from the local filesystem. Don't edit or commit design docs.",
    );
    expect(filePrompt).toContain("Read the repository's guidance and the spec, then wait");

    expect(linearPrompt).toContain(
      "- Spec: the Linear issue at https://linear.app/acme/issue/ENG-142. Read it through the configured MCP server.",
    );
    expect(linearPrompt).toContain("Read the repository's guidance and the spec, then wait");
  });

  it("omits both spec and task when no target is given", () => {
    const prompt = buildInteractivePrompt(base);

    expect(prompt).toContain(
      "Read the repository's guidance, then wait for the user to tell you what to do. The user drives this session.",
    );
    expect(prompt).not.toMatch(/\bspecs?\b|Task:|design docs|\bMCP\b/i);
  });
});

describe("PR context", () => {
  it("keeps PRs out of native GitHub stacks, even with custom feature instructions", () => {
    const target = { kind: "prompt", text: "Add rate limiting" } as const;
    const prompts = [
      buildFeaturePrompt({ ...base, target, instructions: "Custom instructions." }),
      buildInteractivePrompt({ ...base, target }),
    ];

    for (const prompt of prompts) {
      expect(prompt).toContain(
        "- PR base: `main`\n- Any PR you open must be a regular PR against that base. Don't add it to a native GitHub stack,",
      );
    }
  });
});

describe("asking the user", () => {
  it("is explained once in every kind of run, even with custom instructions", () => {
    const target = { kind: "prompt", text: "Add rate limiting" } as const;
    const instructions = "Custom instructions.";
    const followup = { ...base, prUrl: "https://pr", threads: [], checks: [], push: true };
    const restack = { ...base, base: "main", cut: "abc", baseSha: null, push: true };

    for (const prompt of [
      buildFeaturePrompt({ ...base, target }),
      buildFeaturePrompt({ ...base, target, instructions }),
      buildFollowupPrompt(followup),
      buildFollowupPrompt({ ...followup, instructions }),
      buildRestackPrompt(restack),
      buildInteractivePrompt(base),
    ]) {
      expect(prompt.split("`openmill needs-input ")).toHaveLength(2);
      expect(prompt).toContain("just ask in a normal message");
    }
  });
});

describe("buildFollowupPrompt", () => {
  it("keeps Context target-aware for file and inline prompt targets", () => {
    const common = {
      prUrl: "https://github.com/acme/repo/pull/42",
      branch: base.branch,
      threads: ["t1"],
      checks: [],
      push: false,
    };

    const filePrompt = buildFollowupPrompt({
      ...common,
      target: { kind: "file", path: "/repo/docs/spec.md" },
    });
    const promptTarget = buildFollowupPrompt({
      ...common,
      target: { kind: "prompt", text: "Add rate limiting" },
    });

    expect(filePrompt).toContain(
      "Read it from the local filesystem. Don't edit or commit design docs.",
    );
    expect(promptTarget).toContain("\n\nTask:\n\nAdd rate limiting\n\n## Instructions");
    expect(promptTarget).not.toMatch(/\bspecs?\b|design docs|\bMCP\b/i);
  });

  it.each([
    [true, "- Push mode: commit and push your changes after the checks pass."],
    [
      false,
      "- Push mode: commit your changes locally, then stop and say the changes are ready for review. Do not push.",
    ],
  ])("never asks for replies (push: %s)", (push, pushMode) => {
    const common = {
      prUrl: "https://github.com/acme/repo/pull/42",
      branch: base.branch,
      threads: ["t1"],
      checks: [],
      push,
    };

    const prompt = buildFollowupPrompt(common);

    expect(prompt).toContain(pushMode);
    expect(prompt).toContain("Do not post GitHub comments, reply to review threads,");
    expect(buildFollowupPrompt({ ...common, instructions: "Custom." })).not.toMatch(
      /reply|replies/i,
    );
  });

  it("points at the review body only when a review requested changes", () => {
    const common = {
      prUrl: "https://github.com/acme/repo/pull/42",
      branch: base.branch,
      threads: [],
      checks: [],
      push: false,
      instructions: "Custom instructions.",
    };

    expect(buildFollowupPrompt({ ...common, changesRequestedReviewId: "PRR_1" })).toContain(
      "- Review feedback to address: CHANGES_REQUESTED review PRR_1. Read its body with `gh pr view",
    );
    expect(buildFollowupPrompt(common)).not.toContain("CHANGES_REQUESTED");
  });
});

describe("buildTakeoverPrompt", () => {
  const input = {
    prompt: "Do the work.\n",
    branch: base.branch,
    base: "origin/main",
    transcript: null,
    reason: null,
  };

  it("puts the checks before the run's own prompt, and fits them to the kind of run", () => {
    const feature = buildTakeoverPrompt({ ...input, kind: "feature", prUrl: null });
    const withPr = buildTakeoverPrompt({ ...input, kind: "feature", prUrl: "https://pr" });
    const followup = buildTakeoverPrompt({ ...input, kind: "followup", prUrl: "https://pr" });
    const restack = buildTakeoverPrompt({ ...input, kind: "restack", prUrl: "https://pr" });

    for (const prompt of [feature, withPr, followup, restack]) {
      expect(prompt).toMatch(/^Another agent already started this job in this worktree/);
      expect(prompt).toContain(
        "check `git status`, `git log`, and the diff against `origin/main` to see what's done.",
      );
      expect(prompt).toMatch(/already done\.\n(- .*\n)?\nDo the work\.\n$/);
    }

    expect(feature).not.toContain("PR is already open");
    expect(withPr).toContain("The PR is already open at https://pr.");
    expect(followup).toContain("If `origin/openmill/example` has commits this worktree doesn't");
    expect(restack).toContain("If a rebase is in progress, continue it");
  });

  it("points to the other agent's transcript when there is one", () => {
    const run = { ...input, kind: "feature", prUrl: null } as const;
    const found = buildTakeoverPrompt({
      ...run,
      transcript: "/home/.claude/projects/p/1.jsonl",
      reason: "usage limit reached",
    });

    expect(found).toContain("transcript at `/home/.claude/projects/p/1.jsonl`");
    expect(found).toContain("- The job stopped with this reason: usage limit reached\n");
    expect(found).not.toContain("You can't see its conversation");
    expect(buildTakeoverPrompt(run)).toContain("You can't see its conversation");
    expect(buildTakeoverPrompt(run)).not.toContain("transcript");
  });
});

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
