import { stripVTControlCharacters } from "node:util";
import { expect, it } from "vitest";
import { hyperlink, table, truncate } from "./output.ts";

it("aligns columns when a cell is a hyperlink", () => {
  const link = hyperlink("#41", "https://github.com/some-org/app.js/pull/41");
  const lines = table(
    ["PR", "UPDATED"],
    [
      [link, "12m"],
      ["", "2m"],
      ["#1234", "9m"],
    ],
  );

  expect(link).toBe("\x1b]8;;https://github.com/some-org/app.js/pull/41\x07#41\x1b]8;;\x07");
  expect(stripVTControlCharacters(lines).split("\n")).toEqual([
    "PR     UPDATED",
    "#41    12m",
    "       2m",
    "#1234  9m",
  ]);
});

it("truncates by terminal columns without splitting a character", () => {
  expect(truncate("fix login", 9)).toBe("fix login");
  expect(truncate("fix login", 5)).toBe("fix…");
  expect(truncate("修正ログイン", 6)).toBe("修正…");
  expect(truncate("ok 👩‍💻👩‍💻", 6)).toBe("ok 👩‍💻…");
});
