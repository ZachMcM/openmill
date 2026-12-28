import { expect, it } from "vitest";
import { resolveExecution, type ExecutionOverrides, type ExecutionSettings } from "./execution.ts";

const base: ExecutionSettings = { runner: "rex", agent: "claude", model: "opus", effort: "high" };

it.each<[string, ExecutionOverrides[], Partial<ExecutionSettings>]>([
  ["inherits everything it leaves out", [{}], {}],
  ["treats undefined as left out", [{ agent: undefined, model: undefined }], {}],
  [
    "clears the rest when the runner changes",
    [{ runner: "t3" }],
    { runner: "t3", agent: null, model: null, effort: null },
  ],
  [
    "clears the model and effort when the agent changes",
    [{ agent: "codex" }],
    { agent: "codex", model: null, effort: null },
  ],
  ["keeps everything when the values are the same", [{ runner: "rex", agent: "claude" }], {}],
  ["keeps the effort when the model changes", [{ model: "haiku" }], { model: "haiku" }],
  ["keeps the effort when the model is cleared", [{ model: null }], { model: null }],
  ["clears only the effort", [{ effort: null }], { effort: null }],
  [
    "treats clearing the agent as a change",
    [{ agent: null }],
    { agent: null, model: null, effort: null },
  ],
  [
    "applies settings from the same layer after a reset",
    [{ runner: "t3", agent: "claude", effort: "low" }],
    { runner: "t3", model: null, effort: "low" },
  ],
  [
    "applies settings from the same layer after an agent change",
    [{ agent: "codex", model: "gpt" }],
    { agent: "codex", model: "gpt", effort: null },
  ],
  [
    "lets a later layer win",
    [{ model: "haiku" }, { model: "sonnet", effort: null }, { effort: "low" }],
    { model: "sonnet", effort: "low" },
  ],
  [
    "doesn't bring settings back when a later layer returns to the first agent",
    [{ agent: "codex", model: "gpt" }, { agent: "claude" }],
    { model: null, effort: null },
  ],
])("%s", (_name, layers, changed) => {
  expect(resolveExecution(base, ...layers)).toEqual({ ...base, ...changed });
});

it("treats setting an agent where there was none as a change", () => {
  expect(resolveExecution({ runner: "t3", model: "opus" }, { agent: "claude" })).toEqual({
    runner: "t3",
    agent: "claude",
    model: null,
    effort: null,
  });
});
