import { linkSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { chmod } from "node:fs/promises";
import type { Server } from "node:net";

export async function listenUnixSocket(server: Server, socket: string): Promise<void> {
  // The pid lock is held, so any socket file left behind belongs to a dead server.
  rmSync(socket, { force: true });

  const umask = process.umask(0o177);

  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(socket, () => {
        server.off("error", reject);
        resolve();
      });
    });
  } finally {
    process.umask(umask);
  }

  await chmod(socket, 0o600);
}

export function acquirePidLock(path: string, label: string): void {
  const draft = `${path}.${process.pid}`;

  // Linking a finished file into place means another process never reads a lock without a PID in it,
  // which would look like one that a dead process left behind.
  writeFileSync(draft, String(process.pid), { mode: 0o600 });

  try {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        linkSync(draft, path);

        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
          throw error;
        }

        const pid = lockOwner(path);

        if (pid !== undefined) {
          throw new Error(`an openmill ${label} is already running (pid ${pid})`, { cause: error });
        }

        rmSync(path, { force: true });
      }
    }
  } finally {
    rmSync(draft, { force: true });
  }

  throw new Error(`could not take the ${label} lock at ${path}`);
}

// The live process that holds a PID lock, if there is one.
export function lockOwner(path: string): number | undefined {
  try {
    const pid = Number(readFileSync(path, "utf8").trim());

    return Number.isInteger(pid) && pid > 0 && isAlive(pid) ? pid : undefined;
  } catch {
    // There is no lock, or its owner released it just now.
    return undefined;
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);

    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}
