# How it works

How openmill runs jobs in Rex, watches GitHub PRs, restacks dependent branches, and tracks job
state.

## Worker, server, and storage

openmill has two parts:

- **The worker** is a background process on each machine that runs jobs. It owns the git worktrees,
  Rex tabs, agents, concurrency, notifications, GitHub polling, and `config.json`. The first CLI
  command that needs it starts it.
- **The server** stores jobs, runs, dependencies, and what workers last saw of each PR. It decides
  which jobs are blocked. It never runs `git`, `gh`, or an agent.

They are always separate processes. By default the server is `local`: the worker starts it on the
same machine and leaves it running when the worker stops. It can also run on another machine and
serve several workers:

```text
openmill CLI
   │  ~/.openmill/worker.sock
worker ──── ~/.openmill/server.sock ──── local server ──── ~/.openmill/openmill.db
   │
   └─ or ── SSH tunnel ──── server on another host ──── its ~/.openmill/openmill.db
```

- **Unix sockets.** The CLI talks HTTP to the worker on `~/.openmill/worker.sock`, and the server
  listens on `~/.openmill/server.sock` on its machine. Both have mode `0600`, and neither binds a
  TCP port. `openmill watch` subscribes to `GET /events` over Server-Sent Events (SSE).
- **SSH.** For a remote server, the worker keeps one `ssh -N -L` process that forwards a local
  socket to the server's. Commands reuse it, so they don't each open an SSH connection.
- **SQLite.** Jobs live in `openmill.db`, opened only by the server through Node's built-in
  `node:sqlite` (`DatabaseSync`) with `PRAGMA user_version` migrations.

State lives under `~/.openmill`, or `OPENMILL_HOME` when set.

Each job belongs to the worker that queued it. Only that worker starts it, sends follow-ups, and
restacks it. See [Servers and workers](./servers.md) to share a server between machines.

## Running jobs

Each job stores its runner when you add it and keeps it, unless you re-add it with `--force`, or
with `--runner` before it starts. Every job gets its own git worktree and branch. openmill doesn't
keep the agent as its own child process, so running jobs survive a worker or server restart. When
the worker comes back up, it reads their status from the runner and picks up where it left off.

If the worker is killed while a job is starting, the runner may have created a session that openmill
never saved. On the next start, openmill looks for it: a Rex tab with the job's name and worktree.
If it finds one, the job keeps running in it. Otherwise the job fails, and you can requeue it.

When concurrency slots are limited, queued follow-ups and restacks start ahead of new feature jobs,
though a repo with two or more free slots keeps one for a new job that's ready to start.

### Rex

For `add` and `adopt`, the CLI sends the calling pane's `REX_BLOCK` to the worker. The Rex runner
looks up the pane on its configured server and saves the session ID on the job. All jobs in a batch
share one lookup. Renaming the session or moving the pane later doesn't change the saved ID.

openmill creates the worktree and runs the repo's
[`rex_worktree_setup`](./configuration.md#rex-worktree-setup) command in it, if you set one. The
command has 5 minutes, and other jobs in the repo can start while it runs. If it fails, the job
fails and no agent starts. If it succeeds, openmill starts the agent in a background tab in the
saved session. If the job has no saved session or that session no longer exists, the runner uses the
shared `openmill` session. The same rule applies when reopening a tab. See [Rex
jobs](./usage.md#rex-jobs).

The agent reports its status to the terminal, and Rex passes it on:

- **Status events.** While any Rex job is tracked, openmill keeps one `rex events --all --json`
  process running. When a job's status changes or its tab closes, openmill reads the current status
  right away.
- **Backup check.** openmill also reads every Rex job's status every 30 seconds. If the event
  process stops, it restarts the process and meanwhile checks every 2.5 seconds, or every 15 seconds
  in repos with only `done` jobs left to watch.
- **When a turn ends.** `done` or `error` ends the turn at once. `idle` has to last 15 seconds,
  because Codex reports it briefly before starting. By default, OpenCode reports only `idle` after a
  turn, even one that failed, so its turns take that long to settle. A status from before openmill
  sent its prompt never counts.
- **Sign-in requests.** A sign-in request has to last 5 seconds before the job moves to
  `needs_input`, because Antigravity reports one briefly at every start.
- **When a turn doesn't start.** If the agent reports nothing new within 2 minutes of the prompt,
  the job moves to `needs_input`.

If you close a job's tab while its agent is working, the job fails with "the agent exited", unless
its branch already has a PR. The next time openmill needs the agent, for a follow-up, a restack, or
a retry with `openmill requeue`, it opens a new tab and resumes the same conversation. It doesn't
reopen tabs on its own.

A Rex restart brings tabs back as plain shells. Rex may restart the agent itself, so openmill waits
30 seconds before it treats the agent as gone. It never types into a tab that isn't running the
job's agent.

### Handing off a job

`openmill handoff <id> <agent>` has another agent continue a `failed` or `needs_input` job, such as
when the first one hit a usage limit:

1. openmill checks that the new agent can run and finds the old agent's transcript. Then it closes
   the old agent's tab, so that two agents never share the worktree.
2. The job goes back to `queued` with its ID, target, dependencies, base branch, PR, branch, and
   worktree. The worktree isn't touched, so commits, uncommitted changes, and a half-finished rebase
   are all still there.
3. The new agent starts its own session, because agents can't resume each other's conversations. Its
   prompt is the usual one for the feature, follow-up, or restack it's continuing. It starts with a
   note that another agent worked here, and to check `git status`, the log, and the diff against the
   base first.

The note also says why the job stopped and gives the path of the old agent's transcript. It tells the
new agent to look there for decisions, unanswered questions, and anything you asked for that isn't
done yet. openmill doesn't copy or summarize the file. It finds it by the agent's own session ID, in
the folder where that agent keeps its sessions. Agents can change where that is, so if the file can't
be found, `handoff` says so and the new agent only has the worktree to go on. OpenCode keeps its
sessions in a database, so openmill exports the job's session to a file in the worktree's git data,
which is removed with the worktree.

A job can also stop after its last run has finished: in a turn you started yourself, when the agent
asks a question as it opens the PR, or when openmill can't start its next follow-up or restack, such
as when the attempts run out. The new agent then continues
what was in progress instead of repeating that run. It commits its changes and leaves the push to
you, unless you already asked for one, and the follow-up limit starts over. Only the transcript says
what was in progress, so openmill refuses this handoff when it can't find it.

A pending question is dropped, and the new agent asks again if it still needs the answer.

If the new agent fails to start, plain `openmill requeue <id>` tries it again with the same note.
Later follow-ups and restacks use the new agent.

### Turns and draft PRs

openmill also tracks turns you start yourself. If you go to a `done` job's tab and ask for
a change, openmill sees the agent go active, holds follow-ups and restacks until the turn finishes,
and starts watching again once commits are pushed.

A job is `done` once its branch has an open draft PR, or right away when you run `openmill adopt` on
an existing open PR. If an adopted job has no agent yet, openmill waits to start one until a
follow-up or a conflicting rebase needs it, and starts it from `origin/<branch>` instead of the base
branch. If an agent finishes without opening a PR, the job moves to `needs_input` and openmill sends
a desktop notification. openmill won't send it another turn on its own. Go to its tab, which
`openmill show <id>` names, and answer its question or ask it to open the PR. Once a draft PR exists
on the branch, openmill picks it up and moves the job to `done`. If you closed the tab, `openmill
requeue <id>` reopens it with the same conversation. A `needs_input` job doesn't count against
`concurrency`.

### Questions from the agent

An agent can open a draft PR and still need a decision from you. So that the PR doesn't move the job
to `done` and hide the question, the agent explains it in the session, runs [`openmill needs-input
"<reason>"`](./cli.md#openmill-needs-input-reason), and stops. The command only saves the reason.
When the turn ends, the job moves to `needs_input` and you get a notification with the reason.

While the job waits, openmill still finds and watches its PR, and jobs stacked on it can start.
Follow-ups and restacks of the job itself wait. Reply in the job's tab. The job goes back to
`running`, and when that turn ends it finishes the usual way, including any push gate. If no reply
is needed, `openmill requeue <id>` drops the question and moves a job with an open PR to `done`. If
you closed the tab, it reopens the tab instead and keeps the question.

The question is also dropped if the turn ends in an error, the PR merges or closes, or you cancel
the job, hand it off, or start it over with `--force`.

Before you install a version of openmill without `needs-input`, answer or requeue the jobs waiting
on a question. Older versions don't resume those jobs when you reply. If one of them finishes such a
job anyway, openmill drops the leftover question after you upgrade again, or asks it once more if
the session has closed or restarted.

## PR watching

Once a job has an open draft PR, the PR watcher tracks it through three layers:

1. **Fast-lane REST ETag polling.** Conditional GitHub REST requests with `If-None-Match` check
   the PR, its check runs, and its commit statuses. Unchanged endpoints return `304 Not Modified`,
   which don't count against your GitHub API rate limit.
2. **Batched GraphQL fetch.** As soon as a conditional REST check detects a change, openmill
   batches a GraphQL query to pull reviews, review threads, mergeability, and check details right
   away.
3. **Two-minute safety net.** A full GraphQL poll every 120 seconds catches state changes that REST
   ETags can miss, such as a resolved review thread. If GitHub rate-limits the fast lane, the
   2-minute poll keeps running.

Each worker watches the PRs of its own jobs. On a shared server, it also checks whether other
machines' PRs in the same repos have merged or closed, so a stacked job doesn't depend on the other
machine being awake.

The watcher also keeps the PR's title current. The first two layers notice an edited title, and on
Rex the job's tab is renamed to match. If the rename fails, such as when the tab is closed, openmill
logs it and carries on.

Reviews and threads only count when they come from repository owners, members, collaborators, or
logins listed in [`trusted_bots`](./configuration.md). Set `OPENMILL_DEBUG=1` before starting the
worker to log ignored comments.

## Follow-ups and push gates

openmill queues a follow-up turn in the job's worktree when:

- A trusted reviewer opens a review thread, or replies on an unresolved one that a follow-up already
  handled.
- A trusted reviewer requests changes with feedback in the review body, unless the same reviewer has
  approved since.
- CI finishes with a failing check.

Draft review comments wait until you submit the review. Top-level PR comments never start a follow-up.

The default follow-up prompt tells the agent not to comment on GitHub, reply to review threads, or
resolve them. You can ask for replies in a [custom `followup` prompt](./configuration.md#editing-prompts).
Replies the agent posts during a follow-up don't start another one. The agent uses your `gh` login,
so a reply you post yourself on one of those threads before the follow-up finishes counts as the
agent's.

Whether a follow-up pushes automatically depends on [`review_push` and `ci_push`](./configuration.md):

- **`wait` (default for `review_push`).** The agent commits its fix and stops. The job moves to
  `awaiting_push` and notifies you. The follow-up prompt tells the agent not to push. Inspect the
  diff in the worktree, then push the branch yourself, or reply in the Rex tab and have the agent
  push it. openmill never pushes these changes for you. It notices the push, and once the agent is
  idle and the worktree is clean, the job moves to `done`.

  If you reply in the tab, the job shows `running` during that turn. If the turn ends
  without a push and the worktree is clean, the job returns to `awaiting_push` and notifies you again.

  If you discard the commits instead, such as with `git reset --hard origin/<branch>`, the job moves
  to `needs_input`. Run `openmill requeue <id>` to return it to `done`.

- **`auto` (default for `ci_push`).** The agent pushes as soon as checks pass.

If [`followup_attempts`](./configuration.md) runs in a row (3 by default) fail to resolve the same
threads, review, or checks, the job moves to `needs_input` and notifies you.

You can also message the agent yourself once its PR is open. If that turn ends with commits it didn't
push, the job moves to `awaiting_push` too, and to `done` once you push or discard them. If it ends
with uncommitted changes, the job moves to `needs_input`.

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

When a job's PR merges, openmill removes its worktree and local branch. For a Rex job, it closes the
tab too. It keeps them all if the agent is still running a turn, the worktree has uncommitted
changes, or the branch has commits that aren't on `origin`, and logs the reason to
`~/.openmill/worker.log`.

## Notifications

openmill sends native desktop notifications when a PR is opened, checks pass, committed changes are
waiting for a push, follow-up attempts are exhausted, or a job fails or needs input. On macOS,
notifications come from `~/.openmill/Openmill.app` and clicking a banner opens the PR, if the job
has one. Use `openmill show <id>` to find the tab. The machine that runs the job sends its
notifications. On Linux, notifications use `notify-send -a openmill -i <icon>`. See
[Installation](./installation.md) for setup details.

## Job states

| State           | Meaning                                                                                               |
| --------------- | ----------------------------------------------------------------------------------------------------- |
| `queued`        | Waiting for a free concurrency slot or for `--deps` parents to open draft PRs                         |
| `blocked`       | A dependency is `failed`, `needs_input`, `cancelled`, or `closed`                                     |
| `running`       | The agent is running a turn                                                                           |
| `needs_input`   | The agent needs an answer, stopped without finishing, never started, or ran out of follow-up attempts |
| `awaiting_push` | The agent committed changes and they are waiting to be pushed                                         |
| `done`          | The draft PR is open and the worker is watching it                                                    |
| `failed`        | The run hit an error; run `openmill requeue <id>` to retry                                            |
| `merged`        | The PR merged; openmill removes the worktree unless it holds unpushed work                            |
| `closed`        | The PR closed without merging; reopening it moves the job back to `done`                              |
| `cancelled`     | You ran `openmill cancel <id>`                                                                        |

## Known limits

- openmill's Rex runner has only been tested on macOS.
- After Rex restarts, a `needs_input` job can switch to `running` and back, which can repeat its
  notification.
- openmill counts any new work by the agent as your reply to its question, including work the agent
  starts on its own. If openmill misses a reply entirely, such as while the worker is stopped, and
  the agent then only reports that it's idle, the job keeps waiting until the next reply.
- After Rex restarts, a job whose agent didn't come back can take about a minute to fail.
- If a resumed agent exits before it reports a status, openmill treats the conversation as lost. A
  follow-up then starts a new conversation with the original prompt.
- openmill finds a Codex conversation through `codex app-server`, which Codex marks as experimental.
  If that lookup fails, the job fails instead of starting over. It finds an Antigravity conversation
  in `~/.gemini/antigravity-cli/cache/last_conversations.json`, which Antigravity doesn't document.
- If you delete a job's Antigravity conversation, its next follow-up starts a new one without the
  original prompt, because Antigravity doesn't report that the old one is missing.
- When an OpenCode turn fails, such as at a usage limit, the job moves to `needs_input` without the
  reason. The job's tab shows it.
- OpenCode jobs share OpenCode's background service with your own sessions, so they're in its session
  list too. Restarting the service, which OpenCode also does itself after an update, interrupts their
  turns. OpenCode then continues them.
- openmill can't close an OpenCode job's session while OpenCode can't be reached, because it couldn't
  tell whether the agent stopped. Handoffs, `--force`, and cleanup fail until it can be. If
  you closed the tab yourself, the job stays `running` until then, or until you cancel it.
- openmill's Grok Build support hasn't been tested with a signed-in account.
- `openmill doctor` checks only the global default agent. One from `--agent` or a repo's config
  is checked when its job starts, and the job fails if the agent is missing or too old.
- If you cancel a job at the moment openmill sends it a message, the agent may keep running.
- Re-adding a job with `--force` can briefly show it as `failed` and send a notification before it is
  queued again.
- If closing a tab fails partway through `openmill add --batch --force`, the tabs already closed stay
  closed and openmill doesn't re-queue any of the jobs.

See [Usage](./usage.md), [CLI reference](./cli.md), [Servers and workers](./servers.md), and
[Configuration](./configuration.md).
