import { createHash } from "node:crypto";
import { lstatSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";

// macOS allows 104 bytes for a Unix socket path, including the terminator.
const MAX_SOCKET_PATH_BYTES = 96;

function socketName(key: string): string {
  return `${createHash("sha256").update(key).digest("hex").slice(0, 12)}.sock`;
}

export function tunnelSocketPath(
  tunnelsDir: string,
  name: string,
  tempDirs: readonly string[],
  uid = process.getuid?.() ?? 0,
): string {
  const candidates = [
    join(tunnelsDir, socketName(name)),
    // Every openmill home shares these directories, so the home is part of the name.
    ...tempDirs.map((dir) => join(dir, `openmill-${uid}`, socketName(`${tunnelsDir}\0${name}`))),
  ];
  const path = candidates.find(
    (candidate) => Buffer.byteLength(candidate) <= MAX_SOCKET_PATH_BYTES,
  );

  if (!path) {
    throw new Error(`no short enough path for a tunnel socket; tried ${candidates.join(", ")}`);
  }

  return path;
}

// The fallback lives in a directory other users may write to, so don't trust one they made.
export function prepareSocketDir(socketPath: string): void {
  const dir = dirname(socketPath);

  mkdirSync(dir, { recursive: true, mode: 0o700 });

  const stats = lstatSync(dir);

  if (!stats.isDirectory() || stats.uid !== process.getuid?.() || (stats.mode & 0o077) !== 0) {
    throw new Error(`${dir} must be a directory that only you can access`);
  }
}
