import { describe, expect, it } from "vitest";
import { parseCommand, resolveEditor } from "./editor.ts";

describe("parseCommand", () => {
  it("splits flags and keeps quoted arguments whole", () => {
    expect(parseCommand(`code --wait`)).toEqual(["code", "--wait"]);
    expect(parseCommand(`"/Applications/My Editor" -w`)).toEqual(["/Applications/My Editor", "-w"]);
    expect(parseCommand(`sh -c 'echo custom >> "$1"' _`)).toEqual([
      "sh",
      "-c",
      'echo custom >> "$1"',
      "_",
    ]);
  });
});

describe("resolveEditor", () => {
  it("prefers VISUAL, then EDITOR, ignoring blank values", () => {
    expect(resolveEditor({ VISUAL: "zed --wait", EDITOR: "nano" })).toEqual({
      command: "zed",
      args: ["--wait"],
    });
    expect(resolveEditor({ VISUAL: "", EDITOR: "nano" })).toEqual({ command: "nano", args: [] });
    expect(resolveEditor({ VISUAL: "  ", EDITOR: "nano" }).command).toBe("nano");
  });
});
