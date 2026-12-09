import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, test } from "vitest";
import { openDb, type Db } from "./client.ts";
import { drizzleMigrations } from "./drizzle-legacy.ts";
import { migrations } from "./migrations.ts";
import { getJob, insertJob, listJobs } from "./queries.ts";

let dir: string;
let db: Db | undefined;

const job = {
  id: "a",
  repoPath: "/repo",
  docPath: "a.md",
  docSnapshot: "# A",
  branchName: "openmill/a",
  worktreePath: "/worktrees/a",
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "openmill-db-"));
});

afterEach(() => {
  db?.close();
  db = undefined;
  rmSync(dir, { recursive: true, force: true });
});

function userVersion(database: Db): number {
  return Number(database.$client.prepare("PRAGMA user_version").get()?.user_version);
}

test("migrates a new database and keeps its data when reopened", () => {
  const path = join(dir, "openmill.db");

  db = openDb(path);

  expect(userVersion(db)).toBe(migrations.length);
  expect(db.$client.prepare("PRAGMA journal_mode").get()?.journal_mode).toBe("wal");
  expect(db.$client.prepare("PRAGMA foreign_keys").get()?.foreign_keys).toBe(1);

  insertJob(db, job);
  db.close();
  db = openDb(path);

  expect(userVersion(db)).toBe(migrations.length);
  expect(listJobs(db).map((row) => row.id)).toEqual(["a"]);
});

test("rolls back a transaction that throws", () => {
  db = openDb(join(dir, "openmill.db"));
  const open = db;

  expect(() =>
    open.transaction((tx) => {
      insertJob(tx, job);
      throw new Error("boom");
    }),
  ).toThrow("boom");
  expect(listJobs(open)).toEqual([]);

  const inserted = open.transaction((tx) => insertJob(tx, job));

  expect(listJobs(open)).toEqual([inserted]);
});

test("adopts a database left partway through the Drizzle migrations", () => {
  const path = join(dir, "openmill.db");
  const legacy = new DatabaseSync(path);

  legacy.exec(drizzleMigrations[0] ?? "");
  legacy.exec(`
    CREATE TABLE __drizzle_migrations (id INTEGER PRIMARY KEY, hash text NOT NULL, created_at numeric);
    INSERT INTO __drizzle_migrations (hash, created_at) VALUES ('init', 0);
    INSERT INTO jobs (id, repoPath, docPath, docSnapshot, branchName, worktreePath, harness)
      VALUES ('a', '/repo', 'a.md', '# A', 'openmill/a', '/worktrees/a', 'claude');
  `);
  legacy.close();

  db = openDb(path);

  expect(userVersion(db)).toBe(migrations.length);
  expect(getJob(db, 1)).toMatchObject({ id: "a", agent: "claude", terminal: null });
  expect(insertJob(db, { ...job, id: "b", terminal: "tmux" }).terminal).toBe("tmux");
  expect(
    db.$client.prepare("SELECT name FROM sqlite_master WHERE name = '__drizzle_migrations'").get(),
  ).toBeUndefined();
});
