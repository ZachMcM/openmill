import { describe, expect, it } from "vitest";
import { canonicalRepoId } from "./repo.ts";

describe("canonicalRepoId", () => {
  it("normalizes SSH, HTTPS, and ssh:// remotes to lowercase host/owner/name", () => {
    expect(canonicalRepoId("git@github.com:Org/Repo.git", "/work/repo")).toBe(
      "github.com/org/repo",
    );
    expect(canonicalRepoId("https://github.com/Org/Repo.git", "/work/repo")).toBe(
      "github.com/org/repo",
    );
    expect(canonicalRepoId("https://user@github.com/Org/Repo", "/work/repo")).toBe(
      "github.com/org/repo",
    );
    expect(canonicalRepoId("ssh://git@github.com/Org/Repo", "/work/repo")).toBe(
      "github.com/org/repo",
    );
    expect(canonicalRepoId("ssh://git@github.com:22/Org/Repo.GIT/", "/work/repo")).toBe(
      "github.com/org/repo",
    );
  });

  it("supports non-GitHub hosts and non-default HTTPS and SSH ports", () => {
    expect(canonicalRepoId("git@gitlab.example.com:Team/Service.git", "/work/svc")).toBe(
      "gitlab.example.com/team/service",
    );
    expect(canonicalRepoId("https://Acme.Ghe.com:8443/Acme/App.git", "/work/app")).toBe(
      "acme.ghe.com:8443/acme/app",
    );
    expect(canonicalRepoId("ssh://git@forge.example:2222/Org/App.git", "/work/app")).toBe(
      "forge.example:2222/org/app",
    );
    expect(canonicalRepoId("ssh://git@forge.example:2223/Org/App.git", "/work/app")).toBe(
      "forge.example:2223/org/app",
    );
  });

  it("falls back to repoPath when origin is missing or cannot be parsed", () => {
    expect(canonicalRepoId(undefined, "/work/local-repo")).toBe("/work/local-repo");
    expect(canonicalRepoId("", "/work/local-repo")).toBe("/work/local-repo");
    expect(canonicalRepoId("   ", "/work/local-repo")).toBe("/work/local-repo");
    expect(canonicalRepoId("/tmp/origin.git", "/work/local-repo")).toBe("/work/local-repo");
    expect(canonicalRepoId("file:///tmp/origin.git", "/work/local-repo")).toBe("/work/local-repo");
    expect(canonicalRepoId("https://github.com/only-owner", "/work/local-repo")).toBe(
      "/work/local-repo",
    );
    expect(canonicalRepoId("git@github.com:Org/.git", "/work/local-repo")).toBe("/work/local-repo");
    expect(canonicalRepoId("https://github.com/Org/.git", "/work/local-repo")).toBe(
      "/work/local-repo",
    );
  });
});
