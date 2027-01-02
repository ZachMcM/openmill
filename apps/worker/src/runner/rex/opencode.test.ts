import { describe, expect, it } from "vitest";
import { isBusy } from "./opencode.ts";

describe("isBusy", () => {
  it("counts a turn as unfinished until the session goes idle after it", () => {
    expect(isBusy({ id: "ses_1", time: {} })).toBe(false);
    expect(isBusy({ id: "ses_1", time: { busy: 1 } })).toBe(true);
    expect(isBusy({ id: "ses_1", time: { busy: 3, idle: 2 } })).toBe(true);
    expect(isBusy({ id: "ses_1", time: { busy: 3, idle: 3 } })).toBe(false);
  });
});
