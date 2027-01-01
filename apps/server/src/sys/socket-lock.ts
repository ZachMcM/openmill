import { closeSync, openSync, readFileSync, rmSync, writeSync } from "node:fs";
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
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = openSync(path, "wx", 0o600);

      writeSync(fd, String(process.pid));
      closeSync(fd);

      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        throw error;
      }

      const pid = Number(readFileSync(path, "utf8").trim());

      if (Number.isInteger(pid) && pid > 0 && isAlive(pid)) {
        throw new Error(`an openmill ${label} is already running (pid ${pid})`, { cause: error });
      }

      rmSync(path, { force: true });
    }
  }

  throw new Error(`could not take the ${label} lock at ${path}`);
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);

    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}
