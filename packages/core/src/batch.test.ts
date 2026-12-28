import { describe, expect, it } from "vitest";
import { parseBatchInput, parseBatchJson } from "./batch.ts";

describe("parseBatchJson and parseBatchInput", () => {
  it("parses an object batch with defaults and stacked deps", () => {
    const raw = JSON.stringify({
      $schema: "https://example.com/openmill-batch.schema.json",
      repo: ".",
      base: "main",
      provider: "claudeAgent",
      model: "claude-sonnet-4-6",
      jobs: [
        { target: "https://linear.app/acme/issue/ENG-140/session-store" },
        {
          target: "https://linear.app/acme/issue/ENG-141/oauth-flow",
          deps: ["eng-140", "eng-140"],
        },
        {
          id: "login-ui",
          target: "docs/login-ui.md",
          deps: ["eng-141"],
          effort: "high",
        },
        {
          id: "rate-limit",
          prompt: "Add rate limiting to POST /login",
          deps: ["login-ui"],
          model: "claude-opus-4-6",
        },
        {
          id: "review-session",
          interactive: true,
          deps: ["rate-limit"],
        },
      ],
    });

    const parsed = parseBatchJson(raw);

    expect(parsed.ok).toBe(true);

    if (!parsed.ok) {
      return;
    }

    expect(parsed.value).toHaveLength(5);
    expect(parsed.value[0]).toMatchObject({
      id: "eng-140",
      idSource: "derived",
      target: { kind: "linear", url: "https://linear.app/acme/issue/ENG-140/session-store" },
      dependsOn: [],
      repo: ".",
      base: "main",
      provider: "claudeAgent",
      model: "claude-sonnet-4-6",
      effort: undefined,
      force: false,
    });
    expect(parsed.value[1]).toMatchObject({
      id: "eng-141",
      idSource: "derived",
      dependsOn: ["eng-140"],
    });
    expect(parsed.value[2]).toMatchObject({
      id: "login-ui",
      idSource: "explicit",
      target: { kind: "file", path: "docs/login-ui.md" },
      dependsOn: ["eng-141"],
      effort: "high",
    });
    expect(parsed.value[3]).toMatchObject({
      id: "rate-limit",
      idSource: "explicit",
      target: { kind: "prompt", text: "Add rate limiting to POST /login" },
      model: "claude-opus-4-6",
    });
    expect(parsed.value[4]).toMatchObject({
      id: "review-session",
      idSource: "explicit",
      target: { kind: "none" },
      interactive: true,
    });
  });

  it("accepts a bare JSON array of jobs", () => {
    const parsed = parseBatchJson(
      JSON.stringify([
        { id: "first", prompt: "First task" },
        { id: "second", prompt: "Second task", deps: ["first"] },
      ]),
    );

    expect(parsed.ok).toBe(true);

    if (!parsed.ok) {
      return;
    }

    expect(parsed.value.map((job) => [job.id, job.dependsOn])).toEqual([
      ["first", []],
      ["second", ["first"]],
    ]);
  });

  it("applies precedence: per-job > CLI defaults > top-level JSON defaults", () => {
    const parsed = parseBatchInput(
      {
        repo: "/top-repo",
        base: "develop",
        runner: "t3",
        provider: "codex",
        model: "gpt-5",
        effort: "medium",
        force: false,
        jobs: [
          { id: "inherited", prompt: "Use CLI override" },
          {
            id: "custom",
            prompt: "Use per-job override",
            repo: "/job-repo",
            base: "release",
            runner: "t3",
            model: "claude-opus-4-6",
            effort: "high",
            force: false,
          },
        ],
      },
      {
        defaults: {
          repo: "/cli-repo",
          base: "main",
          runner: "rex",
          provider: "claudeAgent",
          model: "claude-sonnet-4-6",
          force: true,
        },
      },
    );

    expect(parsed.ok).toBe(true);

    if (!parsed.ok) {
      return;
    }

    expect(parsed.value[0]).toMatchObject({
      repo: "/cli-repo",
      base: "main",
      runner: "rex",
      provider: "claudeAgent",
      model: "claude-sonnet-4-6",
      effort: "medium",
      force: true,
    });
    expect(parsed.value[1]).toMatchObject({
      repo: "/job-repo",
      base: "release",
      runner: "t3",
      provider: "claudeAgent",
      model: "claude-opus-4-6",
      effort: "high",
      force: true,
    });
  });

  it("rejects empty input, invalid JSON, empty jobs, and unknown keys", () => {
    expect(parseBatchJson("   ")).toMatchObject({ ok: false, error: "batch input is empty" });
    expect(parseBatchJson("{bad")).toMatchObject({
      ok: false,
      error: expect.stringContaining("invalid batch JSON"),
    });
    expect(parseBatchInput("not-an-object")).toMatchObject({
      ok: false,
      error: expect.stringContaining("object with a jobs array or an array of jobs"),
    });
    expect(parseBatchInput([])).toMatchObject({
      ok: false,
      error: expect.stringContaining("at least one job"),
    });
    expect(parseBatchInput({ jobs: [] })).toMatchObject({
      ok: false,
      error: expect.stringContaining("at least one job"),
    });
    expect(parseBatchInput({ jobs: [{ prompt: "ok", dependsOn: ["a"] }] })).toMatchObject({
      ok: false,
      error: expect.stringContaining("dependsOn"),
    });
    expect(parseBatchInput({ extra: true, jobs: [{ prompt: "ok" }] })).toMatchObject({
      ok: false,
      error: expect.stringContaining("extra"),
    });
  });

  it("rejects invalid targets, invalid job IDs, and invalid deps with job indices", () => {
    expect(parseBatchInput([{ target: "docs/a.md", prompt: "also prompt" }])).toMatchObject({
      ok: false,
      error: expect.stringContaining("jobs[0]"),
    });
    expect(parseBatchInput([{ id: "bad/id", prompt: "hi" }])).toMatchObject({
      ok: false,
      error: expect.stringContaining("jobs[0] (bad/id)"),
    });
    expect(parseBatchInput([{ prompt: "hi", deps: [""] }])).toMatchObject({
      ok: false,
      error: expect.stringContaining("deps must not contain empty job IDs"),
    });
    expect(parseBatchInput([{ prompt: "hi", deps: ["bad/dep"] }])).toMatchObject({
      ok: false,
      error: expect.stringContaining("invalid dependency"),
    });
    expect(parseBatchInput([{ interactive: false }])).toMatchObject({
      ok: false,
      error: expect.stringContaining("jobs[0]"),
    });
  });

  it("rejects duplicate explicit IDs within the same repo but allows them across repos", () => {
    const sameRepo = parseBatchInput([
      { id: "auth", prompt: "First" },
      { id: "auth", prompt: "Second" },
    ]);

    expect(sameRepo).toMatchObject({
      ok: false,
      error: expect.stringContaining('duplicate job id "auth"'),
    });

    const normalizedSameRepo = parseBatchInput(
      [
        { id: "auth", prompt: "First", repo: "." },
        { id: "auth", prompt: "Second", repo: "./" },
      ],
      { resolveRepo: () => "/abs/repo" },
    );

    expect(normalizedSameRepo).toMatchObject({
      ok: false,
      error: expect.stringContaining('duplicate job id "auth"'),
    });

    const differentRepos = parseBatchInput([
      { id: "auth", prompt: "First", repo: "/repo-a" },
      { id: "auth", prompt: "Second", repo: "/repo-b" },
    ]);

    expect(differentRepos.ok).toBe(true);
  });

  it("rejects cycles and closed independent-parent diamonds among explicit IDs", () => {
    expect(
      parseBatchInput([
        { id: "a", prompt: "A", deps: ["b"] },
        { id: "b", prompt: "B", deps: ["a"] },
      ]),
    ).toMatchObject({
      ok: false,
      error: expect.stringContaining("dependency cycle: a -> b -> a"),
    });

    expect(parseBatchInput([{ id: "a", prompt: "A", deps: ["a"] }])).toMatchObject({
      ok: false,
      error: expect.stringContaining("dependency cycle: a -> a"),
    });

    expect(
      parseBatchInput([
        { id: "a", prompt: "A" },
        { id: "b", prompt: "B" },
        { id: "c", prompt: "C", deps: ["a", "b"] },
      ]),
    ).toMatchObject({
      ok: false,
      error: expect.stringContaining("ancestor chain"),
    });
  });

  it("allows valid ancestor chains, external deps, and derived-ID stacking without false positives", () => {
    expect(
      parseBatchInput([
        { id: "c", prompt: "C", deps: ["a", "b"] },
        { id: "b", prompt: "B", deps: ["a"] },
        { id: "a", prompt: "A" },
      ]).ok,
    ).toBe(true);

    // Stacking onto existing jobs outside the batch is validated on the server.
    expect(
      parseBatchInput([
        { id: "a", prompt: "A", deps: ["existing-parent"] },
        { id: "b", prompt: "B", deps: ["a", "existing-root"] },
      ]).ok,
    ).toBe(true);

    // A derived prompt slug can match an existing job in deps; the server suffixes it (-2).
    expect(parseBatchInput([{ prompt: "Add tests", deps: ["add-tests"] }]).ok).toBe(true);
  });
});
