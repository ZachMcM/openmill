import { chmodSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { prepareSocketDir, tunnelSocketPath } from "./socket-path.ts";

const TEMP = join("/", "var", "folders", "xx", "y".repeat(30), "T");
const LONG_HOME = join("/", "h".repeat(100), "tunnels");

it("keeps the socket in the openmill home when the path fits", () => {
  const dir = join("/", "home", "me", ".openmill", "tunnels");

  expect(tunnelSocketPath(dir, "box", [TEMP], 501)).toMatch(/tunnels.[0-9a-f]{12}\.sock$/);
});

it("falls back to a short per-user directory for a long home", () => {
  const path = tunnelSocketPath(LONG_HOME, "box", [TEMP], 501);

  expect(path.startsWith(join(TEMP, "openmill-501"))).toBe(true);
  expect(Buffer.byteLength(path)).toBeLessThanOrEqual(96);
});

it("skips a temp directory that is too long as well", () => {
  const path = tunnelSocketPath(LONG_HOME, "box", [join("/", "t".repeat(90)), "/tmp"], 501);

  expect(path.startsWith(join("/tmp", "openmill-501"))).toBe(true);
});

it("gives two long homes different sockets for the same server name", () => {
  const other = join("/", "i".repeat(100), "tunnels");

  expect(tunnelSocketPath(LONG_HOME, "box", [TEMP], 501)).not.toBe(
    tunnelSocketPath(other, "box", [TEMP], 501),
  );
});

it("creates a private directory and rejects one that others can access", () => {
  const root = mkdtempSync(join(tmpdir(), "openmill-socket-"));

  try {
    const dir = join(root, "private");

    prepareSocketDir(join(dir, "a.sock"));
    expect(statSync(dir).mode & 0o777).toBe(0o700);

    chmodSync(dir, 0o755);
    expect(() => prepareSocketDir(join(dir, "a.sock"))).toThrow(/only you can access/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
