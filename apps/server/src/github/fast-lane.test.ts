import { describe, expect, it } from "vitest";
import { apiBase } from "./fast-lane.ts";

describe("apiBase", () => {
  it("uses api.github.com for github.com", () => {
    expect(apiBase("github.com")).toBe("https://api.github.com");
  });

  it("uses the api subdomain for GHE.com tenants", () => {
    expect(apiBase("acme.ghe.com")).toBe("https://api.acme.ghe.com");
  });

  it("uses the /api/v3 prefix for GitHub Enterprise Server", () => {
    expect(apiBase("github.acme.com")).toBe("https://github.acme.com/api/v3");
  });
});
