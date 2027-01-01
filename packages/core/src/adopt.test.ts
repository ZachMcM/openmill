import { describe, expect, it } from "vitest";
import {
  deriveBranchId,
  parseAdoptTarget,
  parseGitRemote,
  parsePrUrl,
  sameRepository,
  validateBranchName,
} from "./adopt.ts";

describe("parsePrUrl", () => {
  it("parses GitHub and GHE PR URLs including subpages, query strings, and hashes", () => {
    expect(parsePrUrl("https://github.com/ZachMcM/openmill/pull/42")).toEqual({
      host: "github.com",
      owner: "ZachMcM",
      name: "openmill",
      number: 42,
    });
    expect(parsePrUrl("https://github.com/ZachMcM/openmill/pull/42/files?w=1#diff-1")).toEqual({
      host: "github.com",
      owner: "ZachMcM",
      name: "openmill",
      number: 42,
    });
    expect(parsePrUrl("https://github.com/ZachMcM/openmill/pull/42/commits/abc1234")).toEqual({
      host: "github.com",
      owner: "ZachMcM",
      name: "openmill",
      number: 42,
    });
    expect(parsePrUrl("https://acme.ghe.com:8443/acme/app/pull/7/checks")).toEqual({
      host: "acme.ghe.com:8443",
      owner: "acme",
      name: "app",
      number: 7,
    });
  });

  it("rejects non-PR URLs and malformed paths", () => {
    for (const invalid of [
      "https://github.com/ZachMcM/openmill/issues/42",
      "https://github.com/ZachMcM/openmill/pull/0",
      "https://github.com/ZachMcM/openmill/pull/abc",
      "https://github.com/ZachMcM/openmill/pull/42/unknown",
      "https://github.com/ZachMcM/openmill/pull/42/files/extra",
      "ftp://github.com/ZachMcM/openmill/pull/42",
    ]) {
      expect(parsePrUrl(invalid)).toBeUndefined();
    }
  });
});

describe("parseGitRemote and sameRepository", () => {
  it("parses HTTPS, SCP, and SSH git remote URLs", () => {
    expect(parseGitRemote("https://github.com/ZachMcM/openmill.git")).toEqual({
      host: "github.com",
      owner: "ZachMcM",
      name: "openmill",
    });
    expect(parseGitRemote("https://user@github.com/ZachMcM/openmill")).toEqual({
      host: "github.com",
      owner: "ZachMcM",
      name: "openmill",
    });
    expect(parseGitRemote("git@github.com:ZachMcM/openmill.git")).toEqual({
      host: "github.com",
      owner: "ZachMcM",
      name: "openmill",
    });
    expect(parseGitRemote("ssh://git@acme.ghe.com:22/Acme/App.git")).toEqual({
      host: "acme.ghe.com",
      owner: "Acme",
      name: "App",
    });
    expect(parseGitRemote("")).toBeUndefined();
  });

  it("matches repositories case-insensitively and tolerates SSH host aliases", () => {
    const pr = { host: "github.com", owner: "ZachMcM", name: "openmill", number: 12 };

    expect(sameRepository({ host: "github.com", owner: "zachmcm", name: "OPENMILL" }, pr)).toBe(
      true,
    );
    expect(sameRepository({ host: "github-work", owner: "ZachMcM", name: "openmill" }, pr)).toBe(
      true,
    );
    expect(sameRepository({ host: "acme.ghe.com", owner: "ZachMcM", name: "openmill" }, pr)).toBe(
      false,
    );
    expect(sameRepository({ host: "github.com", owner: "other", name: "openmill" }, pr)).toBe(
      false,
    );

    const ghePr = parsePrUrl("https://acme.ghe.com:8443/acme/app/pull/7")!;
    const gheHttps = parseGitRemote("https://acme.ghe.com:8443/acme/app.git")!;
    const gheOtherPort = parseGitRemote("https://acme.ghe.com:9443/acme/app.git")!;
    const gheSsh = parseGitRemote("ssh://git@acme.ghe.com:22/acme/app.git")!;
    const gheCustomSsh = parseGitRemote("ssh://git@acme.ghe.com:2222/acme/app.git")!;

    expect(sameRepository(gheHttps, ghePr)).toBe(true);
    expect(sameRepository(gheSsh, ghePr)).toBe(true);
    expect(sameRepository(gheCustomSsh, ghePr)).toBe(true);
    expect(sameRepository(gheOtherPort, ghePr)).toBe(false);
  });
});

describe("validateBranchName", () => {
  it("strips common ref prefixes and accepts valid branch names", () => {
    expect(validateBranchName("feat/oauth-login")).toEqual({
      ok: true,
      value: "feat/oauth-login",
    });
    expect(validateBranchName("origin/feat/oauth-login")).toEqual({
      ok: true,
      value: "feat/oauth-login",
    });
    expect(validateBranchName("refs/heads/openmill/eng-142")).toEqual({
      ok: true,
      value: "openmill/eng-142",
    });
    expect(validateBranchName("refs/remotes/origin/fix/bug")).toEqual({
      ok: true,
      value: "fix/bug",
    });
  });

  it("rejects empty or invalid git branch names", () => {
    for (const invalid of [
      "",
      "origin/",
      "bad branch",
      "feat..bar",
      "feat//bar",
      "-flag",
      "feat/",
      "feat/.hidden",
      "feat/branch.lock",
      "feat@{1}",
      "@",
    ]) {
      expect(validateBranchName(invalid)).toMatchObject({ ok: false });
    }
  });
});

describe("parseAdoptTarget", () => {
  it("parses PR URLs, PR numbers, and branch names", () => {
    expect(parseAdoptTarget("https://github.com/org/repo/pull/42/files")).toEqual({
      ok: true,
      value: {
        kind: "pr_url",
        url: "https://github.com/org/repo/pull/42",
        ref: { host: "github.com", owner: "org", name: "repo", number: 42 },
      },
    });
    expect(parseAdoptTarget("#42")).toEqual({
      ok: true,
      value: { kind: "pr_number", number: 42 },
    });
    expect(parseAdoptTarget("42")).toEqual({
      ok: true,
      value: { kind: "pr_number", number: 42 },
    });
    expect(parseAdoptTarget("origin/feat/oauth")).toEqual({
      ok: true,
      value: { kind: "branch", name: "feat/oauth" },
    });
  });

  it("rejects empty strings, unsupported URLs, and invalid PR numbers", () => {
    expect(parseAdoptTarget("   ")).toMatchObject({ ok: false });
    expect(parseAdoptTarget("#0")).toMatchObject({ ok: false });
    expect(parseAdoptTarget("#abc")).toMatchObject({ ok: false });
    expect(parseAdoptTarget("https://linear.app/acme/issue/ENG-142")).toMatchObject({ ok: false });
    expect(parseAdoptTarget("https://github.com/org/repo/issues/42")).toMatchObject({ ok: false });
  });
});

describe("deriveBranchId", () => {
  it("strips openmill/ prefix, slugifies slashes, and falls back to PR number", () => {
    expect(deriveBranchId("openmill/eng-142")).toBe("eng-142");
    expect(deriveBranchId("feat/oauth-login")).toBe("feat-oauth-login");
    expect(deriveBranchId("ENG-142/OAuth_Login")).toBe("eng-142-oauth-login");
    expect(deriveBranchId("功能/测试", 42)).toBe("pr-42");
    expect(deriveBranchId("功能/测试")).toBeUndefined();
  });
});
