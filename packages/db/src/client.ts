import { DatabaseSync } from "node:sqlite";
import { adoptDrizzleDb, hasDrizzleJournal } from "./drizzle-legacy.ts";
import { migrations } from "./migrations.ts";

export interface Queryable {
  readonly $client: DatabaseSync;
}

export interface Db extends Queryable {
  transaction<T>(fn: (tx: Queryable) => T): T;
  close(): void;
}

function inTransaction<T>(client: DatabaseSync, fn: () => T): T {
  client.exec("BEGIN");

  try {
    const result = fn();

    client.exec("COMMIT");

    return result;
  } catch (error) {
    client.exec("ROLLBACK");
    throw error;
  }
}

function userVersion(client: DatabaseSync): number {
  return Number(client.prepare("PRAGMA user_version").get()?.user_version);
}

function migrate(client: DatabaseSync): void {
  if (userVersion(client) === 0 && hasDrizzleJournal(client)) {
    inTransaction(client, () => adoptDrizzleDb(client));
  }

  const version = userVersion(client);

  if (version > migrations.length) {
    throw new Error(
      `database schema version ${version} is newer than this version of openmill supports (${migrations.length}); upgrade openmill before starting the server`,
    );
  }

  for (const [index, sql] of migrations.entries()) {
    if (index < version) {
      continue;
    }

    inTransaction(client, () => {
      client.exec(sql);
      client.exec(`PRAGMA user_version = ${index + 1}`);
    });
  }
}

export function openDb(path: string): Db {
  const client = new DatabaseSync(path);

  try {
    client.exec("PRAGMA busy_timeout = 5000;");
    client.exec("PRAGMA journal_mode = WAL;");
    client.exec("PRAGMA foreign_keys = ON;");
    migrate(client);
  } catch (error) {
    client.close();
    throw error;
  }

  const db: Db = {
    $client: client,
    transaction: (fn) => inTransaction(client, () => fn(db)),
    close: () => client.close(),
  };

  return db;
}
