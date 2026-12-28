import { expect, it } from "vitest";
import { executionOptions } from "./agent-option.ts";
import { adoptCommand } from "../commands/adopt.ts";

// Commander would turn a null returned by an option parser into an empty string.
it('reads "default" as null through Commander and leaves out missing flags', () => {
  const command = adoptCommand().action(() => {});

  command.parse(["--agent", "default", "--effort", "high"], { from: "user" });

  expect(executionOptions(command.opts())).toMatchObject({
    agent: null,
    model: undefined,
    effort: "high",
  });
});
