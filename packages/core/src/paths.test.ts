import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { resolvePaths } from "./paths.ts";

afterEach(() => {
  vi.unstubAllEnvs();
});

it("keeps every path inside an explicit home, even when OPENMILL_HOME is set", () => {
  const home = join("custom", "home");

  vi.stubEnv("OPENMILL_HOME", join("env", "home"));

  const { home: root, ...paths } = resolvePaths(home);

  expect(root).toBe(home);

  for (const path of Object.values(paths)) {
    expect(path.startsWith(join(home, "/"))).toBe(true);
  }
});
