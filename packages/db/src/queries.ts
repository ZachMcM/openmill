import type { SQLInputValue, SQLOutputValue } from "node:sqlite";
import type { Queryable } from "./client.ts";
import type {
  Job,
  NewJob,
  NewPrObservationRow,
  NewRun,
  PendingActionRecord,
  PrObservationRow,
  Run,
} from "./schema.ts";
import { jobs, prObservations, runs, type ColumnKind, type Table } from "./tables.ts";

type Row = Record<string, SQLOutputValue>;
type Entry = [column: string, value: SQLInputValue];

function toSql(kind: ColumnKind, value: unknown): SQLInputValue {
  if (value === null) {
    return null;
  }

  if (kind === "json") {
    return JSON.stringify(value);
  }

  if (value instanceof Date) {
    return value.getTime();
  }

  if (typeof value === "boolean") {
    return value ? 1 : 0;
  }

  if (typeof value === "string" || typeof value === "number") {
    return value;
  }

  throw new TypeError(`Cannot store ${typeof value} in a ${kind} column`);
}

function fromSql(kind: ColumnKind, value: SQLOutputValue): unknown {
  if (value === null) {
    return null;
  }

  switch (kind) {
    case "json":
      return JSON.parse(String(value));
    case "boolean":
      return value !== 0;
    case "timestamp":
      return new Date(Number(value));
    default:
      return value;
  }
}

function encode<T>(table: Table<T>, values: Readonly<Record<string, unknown>>): Entry[] {
  return Object.entries<ColumnKind>(table.columns).flatMap(([column, kind]): Entry[] =>
    values[column] === undefined ? [] : [[column, toSql(kind, values[column])]],
  );
}

function decode<T>(table: Table<T>, row: Row): T {
  return Object.fromEntries(
    Object.entries<ColumnKind>(table.columns).map(([column, kind]) => [
      column,
      fromSql(kind, row[column] ?? null),
    ]),
  ) as T;
}

function columnList(entries: Entry[]): string {
  return entries.map(([column]) => `"${column}"`).join(", ");
}

function placeholders(count: number): string {
  return Array.from({ length: count }, () => "?").join(", ");
}

function bindings(entries: Entry[]): SQLInputValue[] {
  return entries.map(([, value]) => value);
}

function selectAll<T>(
  db: Queryable,
  table: Table<T>,
  clause: string,
  ...params: SQLInputValue[]
): T[] {
  return db.$client
    .prepare(`SELECT * FROM ${table.name} ${clause}`)
    .all(...params)
    .map((row) => decode(table, row));
}

function selectOne<T>(
  db: Queryable,
  table: Table<T>,
  clause: string,
  ...params: SQLInputValue[]
): T | undefined {
  const row = db.$client.prepare(`SELECT * FROM ${table.name} ${clause} LIMIT 1`).get(...params);

  return row && decode(table, row);
}

function insert<T>(db: Queryable, table: Table<T>, row: Readonly<Record<string, unknown>>): T {
  const entries = encode(table, row);
  const inserted = db.$client
    .prepare(
      `INSERT INTO ${table.name} (${columnList(entries)}) VALUES (${placeholders(entries.length)}) RETURNING *`,
    )
    .get(...bindings(entries));

  if (!inserted) {
    throw new Error(`Insert into ${table.name} returned no row`);
  }

  return decode(table, inserted);
}

function update<T>(
  db: Queryable,
  table: Table<T>,
  patch: Readonly<Record<string, unknown>>,
  where: string,
  ...params: SQLInputValue[]
): void {
  const entries = encode(table, patch);

  if (entries.length > 0) {
    db.$client
      .prepare(
        `UPDATE ${table.name} SET ${entries.map(([column]) => `"${column}" = ?`).join(", ")} WHERE ${where}`,
      )
      .run(...bindings(entries), ...params);
  }
}

export function listJobs(db: Queryable): Job[] {
  return selectAll(db, jobs, `ORDER BY createdAt, "key"`);
}

export function getJob(db: Queryable, key: number): Job | undefined {
  return selectOne(db, jobs, `WHERE "key" = ?`, key);
}

export function findJobsById(db: Queryable, id: string): Job[] {
  return selectAll(db, jobs, `WHERE id = ? ORDER BY "key"`, id);
}

export function findJob(db: Queryable, repoId: string, id: string): Job | undefined {
  return selectOne(db, jobs, "WHERE repoId = ? AND id = ?", repoId, id);
}

export function insertJob(db: Queryable, job: NewJob): Job {
  return insert(db, jobs, job);
}

export function updateJob(db: Queryable, key: number, patch: Partial<NewJob>): void {
  update(db, jobs, { ...patch, updatedAt: new Date() }, `"key" = ?`, key);
}

// Leaves updatedAt alone, because an edited title isn't progress on the job.
export function setPrTitle(db: Queryable, key: number, prTitle: string): void {
  update(db, jobs, { prTitle }, `"key" = ?`, key);
}

// Leaves updatedAt alone, because renaming a tab isn't progress on the job.
export function setSessionLabel(db: Queryable, key: number, sessionLabel: string | null): void {
  update(db, jobs, { sessionLabel }, `"key" = ?`, key);
}

// Leaves updatedAt alone, because backfilling metadata isn't progress on the job.
export function backfillJobMetadata(
  db: Queryable,
  key: number,
  patch: Partial<Pick<Job, "repoId" | "workerId" | "workerName">>,
): void {
  update(db, jobs, patch, `"key" = ?`, key);
}

// Leaves updatedAt alone, because queuing worker cleanup isn't progress on a finished job.
export function setPendingAction(
  db: Queryable,
  key: number,
  pendingAction: PendingActionRecord | null,
): void {
  update(db, jobs, { pendingAction }, `"key" = ?`, key);
}

export function deleteJobs(db: Queryable, keys: number[]): void {
  if (keys.length > 0) {
    db.$client
      .prepare(`DELETE FROM jobs WHERE "key" IN (${placeholders(keys.length)})`)
      .run(...keys);
  }
}

export function listDependencies(db: Queryable): Array<[number, number]> {
  return db.$client
    .prepare("SELECT jobKey, dependsOnKey FROM job_dependencies ORDER BY jobKey, dependsOnKey")
    .all()
    .map((edge) => [Number(edge.jobKey), Number(edge.dependsOnKey)]);
}

export function setDependencies(db: Queryable, jobKey: number, dependsOnKeys: number[]): void {
  db.$client.prepare("DELETE FROM job_dependencies WHERE jobKey = ?").run(jobKey);

  const insertEdge = db.$client.prepare(
    "INSERT INTO job_dependencies (jobKey, dependsOnKey) VALUES (?, ?)",
  );

  for (const dependsOnKey of dependsOnKeys) {
    insertEdge.run(jobKey, dependsOnKey);
  }
}

export function insertRun(db: Queryable, run: NewRun): Run {
  return insert(db, runs, run);
}

export function updateRun(db: Queryable, id: number, patch: Partial<NewRun>): void {
  update(db, runs, patch, "id = ?", id);
}

export function latestRun(db: Queryable, jobKey: number): Run | undefined {
  return selectOne(db, runs, "WHERE jobKey = ? ORDER BY id DESC", jobKey);
}

export function listRuns(db: Queryable, jobKey: number): Run[] {
  return selectAll(db, runs, "WHERE jobKey = ? ORDER BY id", jobKey);
}

export function listRunsForJobs(db: Queryable, jobKeys: number[]): Run[] {
  if (jobKeys.length === 0) {
    return [];
  }

  return selectAll(
    db,
    runs,
    `WHERE jobKey IN (${placeholders(jobKeys.length)}) ORDER BY id`,
    ...jobKeys,
  );
}

export function latestRuns(db: Queryable, jobKeys: number[]): Map<number, Run> {
  const latest = new Map<number, Run>();

  if (jobKeys.length === 0) {
    return latest;
  }

  const clause = `WHERE jobKey IN (${placeholders(jobKeys.length)}) ORDER BY id`;

  for (const run of selectAll(db, runs, clause, ...jobKeys)) {
    latest.set(run.jobKey, run);
  }

  return latest;
}

export function getRun(db: Queryable, id: number): Run | undefined {
  return selectOne(db, runs, "WHERE id = ?", id);
}

export function getObservation(db: Queryable, jobKey: number): PrObservationRow | undefined {
  return selectOne(db, prObservations, "WHERE jobKey = ?", jobKey);
}

export function listObservations(db: Queryable, jobKeys: number[]): PrObservationRow[] {
  if (jobKeys.length === 0) {
    return [];
  }

  return selectAll(
    db,
    prObservations,
    `WHERE jobKey IN (${placeholders(jobKeys.length)}) ORDER BY jobKey`,
    ...jobKeys,
  );
}

export function saveObservation(db: Queryable, row: NewPrObservationRow): void {
  const entries = encode(prObservations, row);

  db.$client
    .prepare(
      `INSERT INTO pr_observations (${columnList(entries)}) VALUES (${placeholders(entries.length)})
       ON CONFLICT (jobKey) DO UPDATE SET ${entries.map(([column]) => `"${column}" = excluded."${column}"`).join(", ")}`,
    )
    .run(...bindings(entries));
}

export function updateObservation(
  db: Queryable,
  jobKey: number,
  patch: Partial<NewPrObservationRow>,
): void {
  update(db, prObservations, patch, "jobKey = ?", jobKey);
}

export function deleteObservation(db: Queryable, jobKey: number): void {
  db.$client.prepare("DELETE FROM pr_observations WHERE jobKey = ?").run(jobKey);
}
