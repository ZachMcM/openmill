import { describe, expect, it } from "vitest";
import {
  compareVersions,
  isNewerVersion,
  meetsNodeVersion,
  parseVersion,
  supportedAgentVersion,
} from "./versions.ts";

describe("meetsNodeVersion", () => {
  it("accepts 24 and later and rejects older majors", () => {
    expect(meetsNodeVersion("24.0.0")).toBe(true);
    expect(meetsNodeVersion("v26.1.0")).toBe(true);
    expect(meetsNodeVersion("22.12.0")).toBe(false);
  });
});

describe("parseVersion", () => {
  it("parses stable and -rc.<n> versions with or without a v prefix", () => {
    expect(parseVersion("1.2.3")).toEqual({ major: 1, minor: 2, patch: 3, rc: null });
    expect(parseVersion("v1.2.3")).toEqual({ major: 1, minor: 2, patch: 3, rc: null });
    expect(parseVersion("v1.2.0-rc.10")).toEqual({ major: 1, minor: 2, patch: 0, rc: 10 });
    expect(parseVersion("0.0.1-rc.0")).toEqual({ major: 0, minor: 0, patch: 1, rc: 0 });
  });

  it("returns null for invalid tags", () => {
    expect(parseVersion("")).toBeNull();
    expect(parseVersion("latest")).toBeNull();
    expect(parseVersion("1.2")).toBeNull();
    expect(parseVersion("1.2.3-alpha.1")).toBeNull();
    expect(parseVersion("1.2.3-rc")).toBeNull();
    expect(parseVersion("01.2.3")).toBeNull();
    expect(parseVersion("1.2.3-rc.01")).toBeNull();
  });
});

describe("compareVersions", () => {
  it("orders stable, multi-digit rc, and prior versions correctly", () => {
    const ordered = ["1.1.9", "1.2.0-rc.1", "1.2.0-rc.2", "1.2.0-rc.10", "1.2.0"];

    for (let i = 0; i < ordered.length; i++) {
      expect(compareVersions(ordered[i] as string, ordered[i] as string)).toBe(0);

      for (let j = i + 1; j < ordered.length; j++) {
        expect(compareVersions(ordered[j] as string, ordered[i] as string)).toBe(1);
        expect(compareVersions(ordered[i] as string, ordered[j] as string)).toBe(-1);
      }
    }
  });

  it("throws on invalid versions", () => {
    expect(() => compareVersions("invalid", "1.0.0")).toThrow("invalid version");
    expect(() => compareVersions("1.0.0", "1.0.0-beta.1")).toThrow("invalid version");
  });
});

describe("isNewerVersion", () => {
  it("detects a newer major, minor, or patch", () => {
    expect(isNewerVersion("1.0.0", "0.5.1")).toBe(true);
    expect(isNewerVersion("0.6.0", "0.5.1")).toBe(true);
    expect(isNewerVersion("0.5.2", "0.5.1")).toBe(true);
  });

  it("rejects equal and older versions", () => {
    expect(isNewerVersion("0.5.1", "0.5.1")).toBe(false);
    expect(isNewerVersion("0.5.0", "0.5.1")).toBe(false);
  });

  it("compares numerically including multi-digit rc tags", () => {
    expect(isNewerVersion("0.10.0", "0.9.0")).toBe(true);
    expect(isNewerVersion("0.9.0", "0.10.0")).toBe(false);
    expect(isNewerVersion("1.2.0-rc.10", "1.2.0-rc.2")).toBe(true);
    expect(isNewerVersion("1.2.0", "1.2.0-rc.10")).toBe(true);
    expect(isNewerVersion("1.2.0-rc.10", "1.2.0")).toBe(false);
  });

  it("returns false for invalid tags", () => {
    expect(isNewerVersion("bad", "1.0.0")).toBe(false);
    expect(isNewerVersion("1.0.0", "bad")).toBe(false);
  });
});

describe("supportedAgentVersion", () => {
  it("reads each agent's version output", () => {
    expect(supportedAgentVersion("claude", "2.1.295 (Claude Code)\n")).toBe("2.1.295");
    expect(supportedAgentVersion("codex", "codex-cli 0.180.0\n")).toBe("0.180.0");
    expect(supportedAgentVersion("pi", "1.12.0\n")).toBe("1.12.0");
    expect(supportedAgentVersion("opencode", "opencode v2.7.0\n")).toBe("2.7.0");
    expect(supportedAgentVersion("agy", "1.6.4\n")).toBe("1.6.4");
    expect(
      supportedAgentVersion("grok", "grok 2.0.25 (d45bc0d81417, public 1.0.116) [unified]\n"),
    ).toBe("2.0.25");
  });

  it("rejects versions that can't report status, and output without a version", () => {
    expect(() => supportedAgentVersion("claude", "2.1.294 (Claude Code)")).toThrow(/2\.1\.295/);
    expect(() => supportedAgentVersion("codex", "codex-cli 0.99.0")).toThrow(/0\.163\.0/);
    expect(() => supportedAgentVersion("codex", "")).toThrow(/didn't print a version/);
  });
});
