import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  compareVersions,
  isInside,
  isNewerVersion,
  isPrerelease,
  meetsNodeVersion,
  parseVersion,
  pickLatestRelease,
  supportedAgentVersion,
} from "./versions.ts";

describe("meetsNodeVersion", () => {
  it("accepts 24 and later and rejects older majors", () => {
    expect(meetsNodeVersion("24.0.0")).toBe(true);
    expect(meetsNodeVersion("v26.1.0")).toBe(true);
    expect(meetsNodeVersion("22.12.0")).toBe(false);
  });
});

describe("isInside", () => {
  const root = join("prefix", "lib", "node_modules");

  it("matches files under the directory", () => {
    expect(isInside(join(root, "openmill", "dist", "bin", "openmill.mjs"), root)).toBe(true);
  });

  it("rejects siblings that share a name prefix", () => {
    expect(isInside(join("prefix", "lib", "node_modules_old", "openmill"), root)).toBe(false);
  });

  it("rejects the directory itself and its parents", () => {
    expect(isInside(root, root)).toBe(false);
    expect(isInside("prefix", root)).toBe(false);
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

describe("isPrerelease", () => {
  it("detects -rc.<n> versions", () => {
    expect(isPrerelease("1.2.0-rc.1")).toBe(true);
    expect(isPrerelease("v1.2.0-rc.10")).toBe(true);
    expect(isPrerelease("1.2.0")).toBe(false);
    expect(isPrerelease("not-a-version")).toBe(false);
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

describe("pickLatestRelease", () => {
  const releases = [
    { tag_name: "v1.3.0", draft: true, prerelease: false },
    { tag_name: "v1.2.0-rc.2", draft: false, prerelease: true },
    { tag_name: "v1.2.0-rc.10", draft: false, prerelease: true },
    { tag_name: "v1.1.9", draft: false, prerelease: false },
    { tag_name: "not-a-tag", draft: false, prerelease: false },
  ];

  it("ignores drafts and prereleases for stable selection", () => {
    expect(pickLatestRelease(releases, { prerelease: false })?.tag_name).toBe("v1.1.9");
  });

  it("picks the highest semver across stable and rc for prerelease selection", () => {
    expect(pickLatestRelease(releases, { prerelease: true })?.tag_name).toBe("v1.2.0-rc.10");
  });

  it("prefers a shipped stable release over its rc when --prerelease is set", () => {
    const withStable = [...releases, { tag_name: "v1.2.0", draft: false, prerelease: false }];

    expect(pickLatestRelease(withStable, { prerelease: true })?.tag_name).toBe("v1.2.0");
  });

  it("returns undefined when no valid release matches", () => {
    expect(
      pickLatestRelease([{ tag_name: "v1.0.0-rc.1", draft: false, prerelease: true }], {
        prerelease: false,
      }),
    ).toBeUndefined();
  });
});

describe("supportedAgentVersion", () => {
  it("reads each agent's version output", () => {
    expect(supportedAgentVersion("claude", "2.1.295 (Claude Code)\n")).toBe("2.1.295");
    expect(supportedAgentVersion("codex", "codex-cli 0.180.0\n")).toBe("0.180.0");
    expect(supportedAgentVersion("pi", "1.12.0\n")).toBe("1.12.0");
    expect(supportedAgentVersion("opencode", "opencode v2.6.1\n")).toBe("2.6.1");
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
