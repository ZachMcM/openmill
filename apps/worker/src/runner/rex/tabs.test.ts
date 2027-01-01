import { expect, it } from "vitest";
import { fitLabel } from "./tabs.ts";

it("fits a long PR title into the 128 code points Rex allows", () => {
  const longest = "😀".repeat(128);

  expect(fitLabel(longest)).toBe(longest);
  expect(fitLabel(`${longest}!`)).toBe(`${"😀".repeat(127)}…`);
});
