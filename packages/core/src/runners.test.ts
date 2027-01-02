import { expect, it } from "vitest";
import { handoffRequestSchema } from "./api.ts";
import {
  isRunner,
  runnerDescriptor,
  runnerSupportsAgent,
  runnerRequiresAgent,
  runnerManagesWorktree,
} from "./runners.ts";

it("requires a supported Rex agent and an openmill checkout", () => {
  expect(runnerDescriptor("rex").kind).toBe("multiplexer");
  expect(runnerRequiresAgent("rex")).toBe(true);
  expect(runnerSupportsAgent("rex", "codex")).toBe(true);
  expect(runnerSupportsAgent("rex", "claudeAgent")).toBe(false);
  expect(runnerManagesWorktree("rex")).toBe(false);
});

it("describes historical T3 sessions without allowing selection", () => {
  expect(runnerDescriptor("t3").kind).toBe("ade");
  expect(runnerRequiresAgent("t3")).toBe(false);
  expect(runnerSupportsAgent("t3", "codex")).toBe(false);
  expect(runnerManagesWorktree("t3")).toBe(true);
  expect(isRunner("t3")).toBe(false);
  expect(handoffRequestSchema.safeParse({ runner: "t3" }).success).toBe(false);
});

it("defers agent compatibility until the target runner is known", () => {
  expect(handoffRequestSchema.parse({ agent: " custom " })).toEqual({ agent: "custom" });
  expect(handoffRequestSchema.parse({ runner: "rex" })).toEqual({ runner: "rex" });
  expect(handoffRequestSchema.safeParse({ agent: " " }).success).toBe(false);
});
