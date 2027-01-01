import { openDb } from "@openmill/db";
import { createEventBus } from "../sys/events.ts";
import { createStateApp, type StateAppType } from "./app.ts";
import { migrateLocalDb, type LocalMigration } from "./local-migration.ts";
import { StateStore } from "./store.ts";

export interface CreateStateServerOptions {
  dbPath: string;
  version: string;
  shutdown: AbortSignal;
  onShutdown: () => void;
  // For a worker that hosts its own server, whose database may predate workers and repo IDs.
  migration?: LocalMigration;
  log?: (message: string) => void;
}

export interface StateServer {
  app: StateAppType;
  close(): void;
}

// Opens the database without listening anywhere. The caller must hold server.pid.
export async function createStateServer({
  dbPath,
  version,
  shutdown,
  onShutdown,
  migration,
  log,
}: CreateStateServerOptions): Promise<StateServer> {
  const db = openDb(dbPath);

  try {
    if (migration) {
      await migrateLocalDb(db, migration);
    }

    const events = createEventBus(log);
    const app = createStateApp(new StateStore({ db, events }), {
      events,
      version,
      shutdown,
      onShutdown,
    });

    return { app, close: () => db.close() };
  } catch (error) {
    db.close();
    throw error;
  }
}
