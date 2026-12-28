import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { isInside, isPrerelease, meetsNodeVersion, pickLatestRelease } from "./versions.ts";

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

describe("isPrerelease", () => {
  it("detects -rc.<n> versions", () => {
    expect(isPrerelease("1.2.0-rc.1")).toBe(true);
    expect(isPrerelease("v1.2.0-rc.10")).toBe(true);
    expect(isPrerelease("1.2.0")).toBe(false);
    expect(isPrerelease("not-a-version")).toBe(false);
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
