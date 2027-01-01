import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";
import { tryExclusiveLock } from "./lock.ts";

const MODULE = fileURLToPath(new URL("lock.ts", import.meta.url));
// Waits for the start time, so that processes reach the lock together, and then keeps it.
const CONTENDER = `
  const [path, startAt] = process.argv.slice(1);
  const { tryExclusiveLock } = await import(${JSON.stringify(MODULE)});
  while (Date.now() < Number(startAt));
  globalThis.lock = tryExclusiveLock(path);
  console.log(globalThis.lock ? "held" : "refused");
  setInterval(() => {}, 1000);
`;

let dir: string;
let children: ChildProcess[];

async function contend(
  path: string,
  startAt = 0,
): Promise<{ child: ChildProcess; result: string }> {
  const child = spawn(
    process.execPath,
    ["--input-type=module", "-e", CONTENDER, path, String(startAt)],
    { stdio: ["ignore", "pipe", "inherit"] },
  );

  children.push(child);

  const [output] = await once(child.stdout, "data");

  return { child, result: String(output).trim() };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "openmill-lock-"));
  children = [];
});

afterEach(() => {
  for (const child of children) {
    child.kill("SIGKILL");
  }

  rmSync(dir, { recursive: true, force: true });
});

it("frees the lock when its holder is killed", async () => {
  const path = join(dir, "server.lock");
  const { child, result } = await contend(path);

  expect(result).toBe("held");
  expect(tryExclusiveLock(path)).toBeUndefined();

  child.kill("SIGKILL");
  await once(child, "exit");

  const lock = tryExclusiveLock(path);

  expect(lock).toBeDefined();
  lock?.release();
});

it(
  "always gives the lock to one of two processes that ask at once",
  { timeout: 30_000 },
  async () => {
    const startAt = Date.now() + 1_500;
    const pairs = Array.from({ length: 8 }, (_, index) => join(dir, `${index}.lock`));
    const results = await Promise.all(
      pairs.map(async (path) =>
        (await Promise.all([contend(path, startAt), contend(path, startAt)]))
          .map(({ result }) => result)
          .toSorted(),
      ),
    );

    expect(results).toEqual(pairs.map(() => ["held", "refused"]));
  },
);
