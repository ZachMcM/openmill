import { describe, expect, it } from "vitest";
import { parseOpenCodeModel } from "./opencode.ts";

describe("parseOpenCodeModel", () => {
  it.each([
    ["openai/gpt-6", { providerID: "openai", id: "gpt-6" }],
    ["openai/gpt-6#high", { providerID: "openai", id: "gpt-6", variant: "high" }],
    ["openrouter/z-ai/glm-5", { providerID: "openrouter", id: "z-ai/glm-5" }],
  ])("reads %s", (model, parsed) => {
    expect(parseOpenCodeModel(model)).toEqual(parsed);
  });

  it.each([null, "", "gpt-6", "/gpt-6", "openai/", "openai/gpt-6#", "openai/gpt 6"])(
    "rejects %s",
    (model) => {
      expect(parseOpenCodeModel(model)).toBeUndefined();
    },
  );
});
