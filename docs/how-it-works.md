# How it works

This page explains how the openmill server runs jobs through T3 Code, verifies diffs before
committing, watches GitHub PRs, restacks dependent branches, and tracks job state.

## Server and storage

The first CLI command that needs the daemon starts it in the background. State lives under
`~/.openmill` (or `OPENMILL_HOME` when set):

- **Unix socket.** The Hono HTTP server listens on `~/.openmill/server.sock` with mode `0600`.
  It never binds a TCP port. `openmill watch` subscribes to `GET /events` over Server-Sent Events
  (SSE) on the same socket.
- **SQLite.** Job records and watcher state live in `~/.openmill/openmill.db`, opened only by the
  server through Node's built-in `node:sqlite` (`DatabaseSync`) with `PRAGMA user_version`
  migrations.

## T3 Code execution and thread polling

When a job starts, openmill creates an isolated git worktree on a branch for that job and launches
a T3 Code thread:

```sh
t3 thread start --json ...
```

openmill does not pass `--wait` and does not hold a long-lived child process open for the turn.
Instead, a poller runs `t3 thread list --project <path> --json` every 2 to 3 seconds to observe
thread status.

This design gives two practical guarantees:

1. Running jobs survive openmill server restarts. When the server comes back up, it reads thread
   state from T3 Code and resumes tracking.
2. Manual turns you send inside the T3 Code UI are observed automatically. If you step into a
   `done` job's thread and ask for a change, openmill sees the thread become active, holds
   follow-ups and restacks until the turn finishes, and resumes watching once commits are pushed.

A job is `done` when its branch has an open draft PR. If the thread finishes without opening a PR,
the job moves to `needs_input` and openmill sends a desktop notification. openmill does not send
the thread another turn on its own. Open the thread with `openmill open <id>` and answer its
question or ask it to open the PR. Once a draft PR exists on the branch, openmill picks it up and
the job moves to `done`. A `needs_input` job does not count against `concurrency`.

## Pre-commit verification (`openmill-verify` skill)

openmill ships a single `openmill-verify` skill, installed by symlink or copy into your Claude,
Codex, and Antigravity skill directories. There are no Claude or Codex plugins and no static
subagent files. openmill marks every copy it writes with a `.openmill-managed` file and never
replaces or deletes an `openmill-verify` folder it didn't create. See
[Installation](./installation.md#first-run-wizard).

Before committing, the default `feature` and `followup` prompts instruct the agent to run the
`openmill-verify` skill. The skill spawns two fresh-context, read-only subagents in parallel:

1. **Correctness and regressions.** Checks behavior, edge cases, types, and potential regressions
   strictly.
2. **Simplicity, readability, and anti-patterns.** Checks clarity, scope, and maintainability
   strictly.

Each subagent returns `CONFIRMED`, `REFUTED`, or `INCONCLUSIVE`. If a code change is needed, both
verifiers rerun after the fix. The agent commits only when repository checks pass and both
verifiers return `CONFIRMED`.

## PR watching

Once a job has an open draft PR, the PR watcher tracks it through three layers:

1. **Fast-lane REST ETag polling.** Conditional GitHub REST requests with `If-None-Match` check
   the PR, its check runs, and its commit statuses. Unchanged endpoints return `304 Not Modified`,
   which do not count against your GitHub API rate limit.
2. **Batched GraphQL fetch.** As soon as a conditional REST check detects a change, openmill
   batches a GraphQL query to pull reviews, review threads, mergeability, and check details right
   away.
3. **Two-minute safety net.** A full GraphQL poll every 120 seconds catches state changes that REST
   ETags can miss, such as a resolved review thread. If GitHub rate-limits the fast lane, the
   2-minute poll keeps running.

Reviews and threads only count when they come from repository owners, members, collaborators, or
logins listed in [`trusted_bots`](./configuration.md). Set `OPENMILL_DEBUG=1` before starting the
server to log ignored comments.

## Follow-ups and push gates

When a trusted reviewer leaves new unresolved threads, or when CI finishes with a failing check,
openmill queues a follow-up turn in the job's worktree.

Whether a follow-up pushes automatically depends on [`review_push` and `ci_push`](./configuration.md):

- **`wait` (default for `review_push`).** The agent commits its fix and stops. The job moves to
  `awaiting_push` and notifies you. The follow-up prompt tells the agent not to push. Inspect the
  diff in the worktree, then approve in one of two ways:
  - Run `openmill requeue <id>` to let the agent push and post its replies.
  - Push the branch yourself, or reply in the T3 Code thread and have the agent push it. Once the
    thread is idle and the branch is pushed with a clean worktree, the job moves to `done`.
- **`auto` (default for `ci_push`).** The agent pushes as soon as checks and `openmill-verify` pass.

If [`followup_attempts`](./configuration.md) runs in a row (3 by default) fail to resolve the same
threads or checks, the job moves to `needs_input` and notifies you.

## Stacked PRs and restacking

Jobs queued with `--deps` branch from their parent's branch and open their draft PR targeting the
parent branch as soon as the parent has a PR. When a dependency moves to `failed`, `needs_input`,
`cancelled`, or `closed`, downstream jobs move to `blocked` until the dependency recovers.

When a parent PR merges, openmill rebases each direct child onto the parent's base branch,
force-pushes with lease, and retargets the child PR one stack level at a time.

If a rebase conflicts, or if a follow-up push to a parent branch creates a conflict with a child
branch, openmill runs a conflict reconciliation turn under the `review_push` gate. After
`followup_attempts` failed conflict runs against the same base commit, the job moves to
`needs_input`.

When a job's PR merges, openmill removes its worktree and local branch. It keeps both if the T3 Code
thread is still running a turn, the worktree has uncommitted changes, or the branch has commits that
aren't on `origin`, and logs the reason to `~/.openmill/server.log`.

## Notifications

openmill sends native desktop notifications when a PR is opened, checks pass, a gated follow-up is
ready to push, follow-up attempts are exhausted, or a job fails or needs input. On macOS,
notifications come from `~/.openmill/Openmill.app` and clicking a banner opens the PR or T3 Code
thread. On Linux, notifications use `notify-send -a openmill -i <icon>`. See
[Installation](./installation.md) for setup details.

## Job states

| State           | Meaning                                                                       |
| --------------- | ----------------------------------------------------------------------------- |
| `queued`        | Waiting for a free concurrency slot or for `--deps` parents to open draft PRs |
| `blocked`       | A dependency is `failed`, `needs_input`, `cancelled`, or `closed`             |
| `running`       | A T3 Code thread is actively running a turn                                   |
| `needs_input`   | The agent stopped to ask a question or exhausted follow-up attempts           |
| `awaiting_push` | A gated follow-up committed changes and is waiting for your approval to push  |
| `done`          | The draft PR is open and the server is watching it                            |
| `failed`        | The run hit an error; run `openmill requeue <id>` to retry                    |
| `merged`        | The PR merged; openmill removes the worktree unless it holds unpushed work    |
| `closed`        | The PR closed without merging; reopening it moves the job back to `done`      |
| `cancelled`     | You ran `openmill cancel <id>`                                                |

See [Usage](./usage.md), [CLI reference](./cli.md), and [Configuration](./configuration.md).
