import { DatabaseSync } from "node:sqlite";

// SQLite takes the lock in steps, so without a wait two processes can turn each other away and
// neither gets it.
const CONTENTION_WAIT_MS = 1_000;

// Takes a lock that the OS drops when this process exits, however it exits. Returns undefined if
// another process has it.
export function tryExclusiveLock(path: string): { release(): void } | undefined {
  const client = new DatabaseSync(path, { timeout: CONTENTION_WAIT_MS });

  try {
    client.exec("BEGIN EXCLUSIVE");
  } catch (error) {
    client.close();

    // SQLITE_BUSY
    if ((error as { errcode?: number }).errcode === 5) {
      return undefined;
    }

    throw error;
  }

  return { release: () => client.close() };
}
