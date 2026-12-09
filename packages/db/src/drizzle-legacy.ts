import type { DatabaseSync } from "node:sqlite";

// The SQL that Drizzle Kit generated for openmill 0.8.0 and earlier, in the order it ran. Databases
// from those releases record each applied migration as one row in __drizzle_migrations, so the row
// count says which of these still need to run. Together they produce the same schema as migration 1.
export const drizzleMigrations: readonly string[] = [
  `
CREATE TABLE "job_dependencies" (
	"jobKey" integer NOT NULL,
	"dependsOnKey" integer NOT NULL,
	CONSTRAINT "job_dependencies_pk" PRIMARY KEY("jobKey", "dependsOnKey"),
	CONSTRAINT "fk_job_dependencies_jobKey_jobs_key_fk" FOREIGN KEY ("jobKey") REFERENCES "jobs"("key") ON DELETE CASCADE,
	CONSTRAINT "fk_job_dependencies_dependsOnKey_jobs_key_fk" FOREIGN KEY ("dependsOnKey") REFERENCES "jobs"("key") ON DELETE CASCADE
);
CREATE TABLE "jobs" (
	"key" integer PRIMARY KEY AUTOINCREMENT,
	"id" text NOT NULL,
	"repoPath" text NOT NULL,
	"docPath" text NOT NULL,
	"docSnapshot" text NOT NULL,
	"projectSnapshot" text,
	"baseBranch" text,
	"prBaseBranch" text,
	"requestedBase" text,
	"branchName" text NOT NULL,
	"worktreePath" text NOT NULL,
	"harness" text,
	"model" text,
	"effort" text,
	"state" text DEFAULT 'queued' NOT NULL,
	"blockedReason" text,
	"prUrl" text,
	"sessionId" text,
	"createdAt" integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	"updatedAt" integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL
);
CREATE TABLE "runs" (
	"id" integer PRIMARY KEY AUTOINCREMENT,
	"jobKey" integer NOT NULL,
	"harness" text NOT NULL,
	"model" text,
	"effort" text NOT NULL,
	"sessionId" text,
	"recovery" integer DEFAULT false NOT NULL,
	"startedAt" integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	"endedAt" integer,
	"result" text,
	CONSTRAINT "fk_runs_jobKey_jobs_key_fk" FOREIGN KEY ("jobKey") REFERENCES "jobs"("key") ON DELETE CASCADE
);
CREATE INDEX "job_dependencies_depends_on" ON "job_dependencies" ("dependsOnKey");
CREATE UNIQUE INDEX "jobs_repo_id" ON "jobs" ("repoPath","id");
CREATE INDEX "runs_job" ON "runs" ("jobKey");
  `,
  `
CREATE TABLE "pr_observations" (
	"jobKey" integer PRIMARY KEY,
	"prUrl" text NOT NULL,
	"polledAt" integer NOT NULL,
	"state" text NOT NULL,
	"headSha" text NOT NULL,
	"checks" text NOT NULL,
	"unresolvedThreads" text NOT NULL,
	"latestReviewId" text,
	"readyNotifiedSha" text,
	CONSTRAINT "fk_pr_observations_jobKey_jobs_key_fk" FOREIGN KEY ("jobKey") REFERENCES "jobs"("key") ON DELETE CASCADE
);

  `,
  `
ALTER TABLE "jobs" RENAME COLUMN "harness" TO "agent";
ALTER TABLE "runs" RENAME COLUMN "harness" TO "agent";
ALTER TABLE "runs" ADD "blockId" text;
ALTER TABLE "runs" ADD "transcriptPath" text;
ALTER TABLE "runs" DROP COLUMN "recovery";
  `,
  `
ALTER TABLE "jobs" ADD "nextRun" text;
ALTER TABLE "jobs" ADD "restack" text;
ALTER TABLE "runs" ADD "kind" text DEFAULT 'feature' NOT NULL;
ALTER TABLE "runs" ADD "trigger" text;
ALTER TABLE "runs" ADD "gate" text;
ALTER TABLE "runs" ADD "startSha" text;
  `,
  `
ALTER TABLE "runs" ADD "busy" integer DEFAULT false NOT NULL;
  `,
  `
ALTER TABLE "jobs" ADD "permissionMode" text;
ALTER TABLE "runs" ADD "waitingSince" integer;
  `,
  `
ALTER TABLE "pr_observations" ADD "mergeable" integer;
  `,
  `
ALTER TABLE "jobs" ADD "terminal" text;
  `,
  `
ALTER TABLE "runs" ADD "restack" text;
  `,
];

export function hasDrizzleJournal(client: DatabaseSync): boolean {
  return (
    client
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '__drizzle_migrations'")
      .get() !== undefined
  );
}

export function adoptDrizzleDb(client: DatabaseSync): void {
  const applied = Number(
    client.prepare("SELECT count(*) AS applied FROM __drizzle_migrations").get()?.applied,
  );

  for (const sql of drizzleMigrations.slice(applied)) {
    client.exec(sql);
  }

  client.exec("DROP TABLE __drizzle_migrations");
  client.exec("PRAGMA user_version = 1");
}
