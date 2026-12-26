import { describe, expect, it } from "vitest";
import { changedBlock } from "./events.ts";

function sessionEvent(event: unknown): string {
  return JSON.stringify({ type: "session_event", payload: { session_id: "session:1", event } });
}

function blockEvent(name: string, payload: unknown): string {
  return sessionEvent({
    type: "block_event",
    payload: { block_id: "block:1", creator_name: "com.superlogical.terminal", name, payload },
  });
}

describe("changedBlock", () => {
  it.each([
    blockEvent("program_status_changed", {
      id: "",
      record: { state: "working", updated_at: "2026-12-26T15:59:36.951608-04:00" },
      reason: "report",
    }),
    blockEvent("program_status_removed", { ids: [""], reason: "child_exited" }),
    blockEvent("child_exited", { exit_code: 3 }),
    sessionEvent({ type: "block_closed", payload: { block_id: "block:1" } }),
  ])("returns the block of %s", (line) => {
    expect(changedBlock(line)).toBe("block:1");
  });

  it.each([
    blockEvent("process_changed", { generation: 2 }),
    sessionEvent({ type: "block_created", payload: { block_id: "block:1" } }),
    sessionEvent({ type: "active_window_changed", payload: {} }),
    JSON.stringify({ type: "client_left", payload: { client_id: "client:1" } }),
  ])("ignores %s", (line) => {
    expect(changedBlock(line)).toBeUndefined();
  });

  it.each(["", "Error: oops", '{"type":"session_event"}', "null"])("rejects %j", (line) => {
    expect(() => changedBlock(line)).toThrow(/JSON|invalid_type/);
  });
});
