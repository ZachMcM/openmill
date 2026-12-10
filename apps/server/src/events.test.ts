import { describe, expect, it } from "vitest";
import { createSseParser, type SseMessage } from "./events.ts";

function parseAll(chunks: string[]): SseMessage[] {
  const messages: SseMessage[] = [];
  const parse = createSseParser((message) => messages.push(message));

  for (const chunk of chunks) {
    parse(chunk);
  }

  return messages;
}

describe("createSseParser", () => {
  it("reassembles events split across chunks", () => {
    expect(
      parseAll(["event: snap", 'shot\ndata: {"jobs"', ":[]}\n", "\nevent: update\ndata: 1\n\n"]),
    ).toEqual([
      { event: "snapshot", data: '{"jobs":[]}' },
      { event: "update", data: "1" },
    ]);
  });

  it("joins multi-line data and ignores comments and CRLF", () => {
    expect(parseAll([": keepalive\r\n\r\ndata: a\r\ndata: b\r\n\r\n"])).toEqual([
      { event: "message", data: "a\nb" },
    ]);
  });

  it("waits for the blank line before dispatching", () => {
    expect(parseAll(["event: update\ndata: 1\n"])).toEqual([]);
  });
});
