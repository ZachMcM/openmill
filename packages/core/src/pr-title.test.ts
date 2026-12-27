import { expect, it } from "vitest";
import { cleanPrTitle, prLabel } from "./pr-title.ts";

it("keeps a PR title as written, apart from what could disturb a terminal", () => {
  const plain = "--force: don't  drop `$HOME` 👩‍💻 修正";

  expect(cleanPrTitle(plain)).toBe(plain);
  expect(cleanPrTitle("fix\x1b]0;owned\x07 a\r\nb\u2028c \u202Egnp\u2069\n")).toBe(
    "fix ]0;owned  a b c gnp",
  );
});

it("puts the PR number first and has no label until both parts are known", () => {
  const prUrl = "https://github.com/org/repo/pull/57";

  expect(prLabel({ prUrl, prTitle: "-x" })).toBe("#57 -x");
  expect(prLabel({ prUrl, prTitle: null })).toBeNull();
  expect(prLabel({ prUrl: null, prTitle: null })).toBeNull();
});
