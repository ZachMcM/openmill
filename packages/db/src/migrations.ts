const now = "(unixepoch('subsec') * 1000)";

export const migrations: readonly string[] = [
  `
  CREATE TABLE jobs (
    "key" integer PRIMARY KEY AUTOINCREMENT,
    id text NOT NULL,
    repoPath text NOT NULL,
    docPath text NOT NULL,
    docSnapshot text NOT NULL,
    projectSnapshot text,
    baseBranch text,
    prBaseBranch text,
    requestedBase text,
    branchName text NOT NULL,
    worktreePath text NOT NULL,
    agent text,
    permissionMode text,
    terminal text,
    model text,
    effort text,
    state text DEFAULT 'queued' NOT NULL,
    blockedReason text,
    prUrl text,
    sessionId text,
    nextRun text,
    restack text,
    createdAt integer DEFAULT ${now} NOT NULL,
    updatedAt integer DEFAULT ${now} NOT NULL
  );
  CREATE UNIQUE INDEX jobs_repo_id ON jobs (repoPath, id);

  CREATE TABLE job_dependencies (
    jobKey integer NOT NULL REFERENCES jobs ("key") ON DELETE CASCADE,
    dependsOnKey integer NOT NULL REFERENCES jobs ("key") ON DELETE CASCADE,
    PRIMARY KEY (jobKey, dependsOnKey)
  );
  CREATE INDEX job_dependencies_depends_on ON job_dependencies (dependsOnKey);

  CREATE TABLE runs (
    id integer PRIMARY KEY AUTOINCREMENT,
    jobKey integer NOT NULL REFERENCES jobs ("key") ON DELETE CASCADE,
    agent text NOT NULL,
    model text,
    effort text NOT NULL,
    kind text DEFAULT 'feature' NOT NULL,
    "trigger" text,
    gate text,
    startSha text,
    restack text,
    sessionId text,
    blockId text,
    transcriptPath text,
    busy integer DEFAULT false NOT NULL,
    waitingSince integer,
    startedAt integer DEFAULT ${now} NOT NULL,
    endedAt integer,
    result text
  );
  CREATE INDEX runs_job ON runs (jobKey);

  CREATE TABLE pr_observations (
    jobKey integer PRIMARY KEY REFERENCES jobs ("key") ON DELETE CASCADE,
    prUrl text NOT NULL,
    polledAt integer NOT NULL,
    state text NOT NULL,
    headSha text NOT NULL,
    checks text NOT NULL,
    unresolvedThreads text NOT NULL,
    latestReviewId text,
    readyNotifiedSha text,
    mergeable integer
  );
  `,
  `
  ALTER TABLE jobs ADD COLUMN provider text;
  ALTER TABLE jobs ADD COLUMN threadId text;
  ALTER TABLE jobs ADD COLUMN threadLink text;
  ALTER TABLE jobs DROP COLUMN agent;
  ALTER TABLE jobs DROP COLUMN permissionMode;
  ALTER TABLE jobs DROP COLUMN terminal;
  ALTER TABLE jobs DROP COLUMN sessionId;

  ALTER TABLE runs ADD COLUMN provider text;
  ALTER TABLE runs ADD COLUMN threadId text;
  ALTER TABLE runs ADD COLUMN t3RunId text;
  ALTER TABLE runs DROP COLUMN agent;
  ALTER TABLE runs DROP COLUMN sessionId;
  ALTER TABLE runs DROP COLUMN blockId;
  ALTER TABLE runs DROP COLUMN transcriptPath;
  ALTER TABLE runs DROP COLUMN busy;
  ALTER TABLE runs DROP COLUMN waitingSince;
  `,
  `
  ALTER TABLE jobs ADD COLUMN targetKind text NOT NULL DEFAULT 'file';
  ALTER TABLE jobs ADD COLUMN targetRef text;
  ALTER TABLE jobs ADD COLUMN interactive integer NOT NULL DEFAULT 0;
  UPDATE jobs SET targetRef = docPath WHERE targetRef IS NULL;
  ALTER TABLE jobs DROP COLUMN docPath;
  ALTER TABLE jobs DROP COLUMN docSnapshot;
  ALTER TABLE jobs DROP COLUMN projectSnapshot;
  `,
  `
  ALTER TABLE pr_observations ADD COLUMN heldThreads text NOT NULL DEFAULT '[]';
  `,
  `
  CREATE TABLE runs_next (
    id integer PRIMARY KEY AUTOINCREMENT,
    jobKey integer NOT NULL REFERENCES jobs ("key") ON DELETE CASCADE,
    provider text,
    model text,
    effort text,
    kind text DEFAULT 'feature' NOT NULL,
    "trigger" text,
    gate text,
    startSha text,
    restack text,
    threadId text,
    t3RunId text,
    startedAt integer DEFAULT ${now} NOT NULL,
    endedAt integer,
    result text
  );
  INSERT INTO runs_next (
    id, jobKey, provider, model, effort, kind, "trigger", gate,
    startSha, restack, threadId, t3RunId, startedAt, endedAt, result
  )
  SELECT
    id, jobKey, provider, model, effort, kind, "trigger", gate,
    startSha, restack, threadId, t3RunId, startedAt, endedAt, result
  FROM runs;
  DROP TABLE runs;
  ALTER TABLE runs_next RENAME TO runs;
  CREATE INDEX runs_job ON runs (jobKey);
  `,
  `
  ALTER TABLE jobs ADD COLUMN runner text NOT NULL DEFAULT 't3';
  ALTER TABLE jobs ADD COLUMN agentSessionId text;
  ALTER TABLE runs RENAME COLUMN t3RunId TO runnerRunId;
  ALTER TABLE runs ADD COLUMN statusAt integer;
  ALTER TABLE runs ADD COLUMN deliveredAt integer;
  `,
  `
  ALTER TABLE jobs ADD COLUMN rexSessionId text;
  `,
  `
  ALTER TABLE jobs ADD COLUMN prTitle text;
  `,
  `
  ALTER TABLE pr_observations ADD COLUMN threadComments text NOT NULL DEFAULT '{}';
  ALTER TABLE pr_observations ADD COLUMN changesRequestedReviewId text;
  `,
  `
  ALTER TABLE jobs RENAME COLUMN provider TO agent;
  ALTER TABLE runs RENAME COLUMN provider TO agent;
  `,
  `
  ALTER TABLE jobs ADD COLUMN pendingInputReason text;
  `,
  `
  ALTER TABLE jobs ADD COLUMN waitReason text;
  `,
  `
  ALTER TABLE jobs ADD COLUMN sessionLabel text;
  `,
  `
  ALTER TABLE jobs ADD COLUMN repoId text NOT NULL DEFAULT '';
  UPDATE jobs SET repoId = repoPath WHERE repoId = '';
  DROP INDEX jobs_repo_id;
  CREATE UNIQUE INDEX jobs_repo_id ON jobs (repoId, id);
  ALTER TABLE jobs ADD COLUMN workerId text;
  ALTER TABLE jobs ADD COLUMN workerName text;
  ALTER TABLE jobs ADD COLUMN pendingAction text;
  `,
  `
  ALTER TABLE jobs ADD COLUMN takeover integer NOT NULL DEFAULT 0;
  `,
];
