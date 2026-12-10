import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import { exec } from "./exec.ts";

describe("exec", () => {
  it("rejects cleanly without an unhandled EPIPE when a child exits before reading stdin", async () => {
    await expect(
      exec(process.execPath, ["-e", "process.exit(1)"], tmpdir(), {
        input: "x".repeat(200_000),
      }),
    ).rejects.toThrow(/failed:/);
  });
});
