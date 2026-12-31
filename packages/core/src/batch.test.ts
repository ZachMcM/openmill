import { describe, expect, it } from "vitest";
import { addBatchRequestSchema } from "./api.ts";
import { parseBatchInput, parseBatchJson } from "./batch.ts";

describe("parseBatchJson and parseBatchInput", () => {
  it("parses an object batch with defaults and stacked deps", () => {
    const raw = JSON.stringify({
      $schema: "https://example.com/openmill-batch.schema.json",
      repo: ".",
      base: "main",
      agent: "claude",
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

    expect(parsed.value.jobs).toHaveLength(5);
    expect(parsed.value.jobs[0]).toMatchObject({
      id: "eng-140",
      idSource: "derived",
      target: { kind: "linear", url: "https://linear.app/acme/issue/ENG-140/session-store" },
      dependsOn: [],
      repo: ".",
      base: "main",
      force: false,
    });
    expect(parsed.value.jobs[1]).toMatchObject({
      id: "eng-141",
      idSource: "derived",
      dependsOn: ["eng-140"],
    });
    expect(parsed.value.jobs[2]).toMatchObject({
      id: "login-ui",
      idSource: "explicit",
      target: { kind: "file", path: "docs/login-ui.md" },
      dependsOn: ["eng-141"],
      effort: "high",
    });
    expect(parsed.value.jobs[3]).toMatchObject({
      id: "rate-limit",
      idSource: "explicit",
      target: { kind: "prompt", text: "Add rate limiting to POST /login" },
      model: "claude-opus-4-6",
    });
    expect(parsed.value.jobs[4]).toMatchObject({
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

    expect(parsed.value.jobs.map((job) => [job.id, job.dependsOn])).toEqual([
      ["first", []],
      ["second", ["first"]],
    ]);
  });

  it("applies precedence: per-job > CLI defaults > top-level JSON defaults", () => {
    const parsed = parseBatchInput(
      {
        repo: "/top-repo",
        base: "develop",
        runner: "rex",
        agent: "codex",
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
            runner: "rex",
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
          agent: "claude",
          model: "claude-sonnet-4-6",
          force: true,
        },
      },
    );

    expect(parsed.ok).toBe(true);

    if (!parsed.ok) {
      return;
    }

    expect(parsed.value.jobs).toMatchObject([
      { repo: "/cli-repo", base: "main", force: true },
      { repo: "/job-repo", base: "release", force: true },
    ]);
    expect(parsed.value.defaults).toEqual([
      { runner: "rex", agent: "codex", model: "gpt-5", effort: "medium" },
      { runner: "rex", agent: "claude", model: "claude-sonnet-4-6" },
    ]);
    expect(parsed.value.jobs.map((job) => job.runner)).toEqual([undefined, "rex"]);
    expect(parsed.value.jobs[1]).toMatchObject({ model: "claude-opus-4-6", effort: "high" });
  });

  it("keeps null apart from a missing setting through JSON and the batch request", () => {
    const parsed = parseBatchJson(
      JSON.stringify({ model: null, jobs: [{ prompt: "A", agent: null }, { prompt: "B" }] }),
    );

    if (!parsed.ok) {
      throw new Error(parsed.error);
    }

    const { defaults, jobs } = parsed.value;
    const sent = addBatchRequestSchema.parse(
      JSON.parse(JSON.stringify({ defaults, jobs: jobs.map((job) => ({ ...job, repo: "/r" })) })),
    );

    expect(sent.defaults).toEqual([{ model: null }, {}]);
    expect(sent.jobs[0]).toHaveProperty("agent", null);
    expect(sent.jobs[0]).not.toHaveProperty("model");
    expect(sent.jobs[1]).not.toHaveProperty("agent");
    expect(parseBatchInput([{ prompt: "A", runner: null }]).ok).toBe(false);
    expect(parseBatchInput([{ prompt: "A", model: " " }]).ok).toBe(false);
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

  it("rejects T3 Code and its provider IDs for the batch and for each job", () => {
    for (const setting of [{ runner: "t3" }, { agent: "claudeAgent" }]) {
      const [key = ""] = Object.keys(setting);

      expect(parseBatchInput({ ...setting, jobs: [{ prompt: "x" }] })).toMatchObject({
        ok: false,
        error: expect.stringContaining(`${key}: `),
      });
      expect(parseBatchInput([{ prompt: "x", ...setting }])).toMatchObject({
        ok: false,
        error: expect.stringContaining(`jobs[0].${key}: `),
      });
    }
  });

  it("says what replaced the old provider key", () => {
    const job = { prompt: "x", provider: "codex" };

    for (const input of [[job], { provider: "codex", jobs: [{ prompt: "x" }] }]) {
      expect(parseBatchInput(input)).toMatchObject({
        ok: false,
        error: expect.stringContaining('"provider" is now "agent"'),
      });
    }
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
