# CLI reference

Every `openmill` command, flag, and environment variable.

## Job commands

### `openmill add [target]`

Queue a GitHub issue URL, Linear URL, Jira URL, Notion URL, local markdown file, inline prompt, or
interactive session. The job runs on this machine, and `--deps` can name jobs from [any machine on
the same server](./servers.md).

Rex jobs open in the session where you run `add`, including interactive prompts and every job in
`--batch`. Changing `--repo` only changes the target repository. Updating an unstarted job or
using `--force` replaces the saved session. If the pane or session is unavailable, jobs use the
shared `openmill` session. See [Rex jobs](./usage.md#rex-jobs).

| Flag                  | Description                                                                                                                        |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `--id <id>`           | Job ID (auto-derived if omitted)                                                                                                   |
| `--deps <id...>`      | One or more dependency job IDs to stack on top of                                                                                  |
| `-p, --prompt <text>` | Inline prompt target                                                                                                               |
| `--interactive`       | Create a stacked worktree and start the agent without the automatic PR workflow                                                    |
| `--repo <path>`       | Target repo (defaults to the git root of the current directory)                                                                    |
| `--base <branch>`     | Override the base branch for this job                                                                                              |
| `--runner <rex>`      | Where this job runs. Defaults to the repo's runner, then the global one                                                            |
| `--agent <name>`      | Agent for this job: `claude`, `codex`, `pi`, `grok`, or `agy`. Required if none is configured. `default` clears the configured one |
| `--provider <name>`   | Deprecated alias for `--agent`                                                                                                     |
| `--model <name>`      | Model for this job, passed as is to the agent. `default` clears the configured one                                                 |
| `--effort <level>`    | Effort for this job. `default` clears the configured one                                                                           |
| `--force`             | Start an existing job with the same ID over, in the same worktree                                                                  |
| `--batch <path>`      | Queue multiple jobs and their `deps` from a JSON file, or `-` to read stdin                                                        |

If you pass another agent, the job doesn't inherit the model or effort. See [Inheriting and
resetting](./configuration.md#inheriting-and-resetting).

In a terminal, `openmill add` with no target asks what to queue. It shows the settings the job would
get and lets you change them. It only insists on an answer when no agent is configured. Without a
terminal, that's an error that names the flag to pass.

`--batch` accepts either a JSON array of job objects or an object with a `jobs` array and optional
defaults (`repo`, `base`, `runner`, `agent`, `model`, `effort`, `force`). Each job object supports
`target`, `prompt`, `id`, `deps`, `interactive`, `repo`, `base`, `runner`, `agent`, `model`,
`effort`, and `force`. Use `null` to clear an inherited `agent`, `model`, or `effort`. CLI flags
(`--repo`, `--base`, `--runner`, `--agent`, `--model`, `--effort`, `--force`) act as defaults for
the batch; per-job JSON fields override them, except `--force`, which applies to every job in the
batch. `--batch` cannot be combined with `[target]`, `--id`, `--deps`, `--prompt`, or
`--interactive`. openmill validates the JSON schema, targets, conflicts, and dependency DAG up front
and writes nothing if any check fails. See [Usage](./usage.md#batch-and-stack-queueing) for
examples.

### `openmill adopt [target]`

Bring an existing open GitHub PR or branch into openmill so it joins the dependency tree, PR
watcher, review and CI follow-ups, and restacking loop. `target` can be a GitHub PR URL, a PR
number (`42` or `#42`), or a branch name. Omit `target` to adopt the current branch.

When `target` resolves to an open same-repo PR, the job starts in `done` and openmill begins
watching it right away. When `target` is a branch with no open PR yet, the job starts in
`needs_input` and moves to `done` once you open a PR on that branch. openmill starts an agent on
`origin/<branch>` when a follow-up or conflicting restack needs one. Rex jobs remember the session
where you run `adopt`, just as they do for `add`.

| Flag                | Description                                                                                       |
| ------------------- | ------------------------------------------------------------------------------------------------- |
| `--id <id>`         | Job ID (auto-derived from the branch or PR if omitted)                                            |
| `--deps <id...>`    | Dependency job IDs to stack on top of (comma-separated or repeated)                               |
| `--repo <path>`     | Target repo (defaults to the git root of the current directory)                                   |
| `--base <branch>`   | Base branch when adopting a branch with no open PR and no `--deps`                                |
| `--runner <rex>`    | Where follow-ups and restacks run. Defaults to the repo's runner, then the global one             |
| `--agent <name>`    | Agent for follow-ups and restacks, with the same values as [`openmill add`](#openmill-add-target) |
| `--provider <name>` | Deprecated alias for `--agent`                                                                    |
| `--model <name>`    | Model for follow-ups and restacks                                                                 |
| `--effort <level>`  | Effort for follow-ups and restacks                                                                |

### `openmill ls`

Print a fast, one-shot table of jobs. Hides `merged`, `cancelled`, and `closed` jobs by default.

Jobs are drawn as a tree, with each job under the one it's stacked on:

```text
JOB                  STATE        PR                        UPDATED  REASON
runner-contract      done         #41 Add the runner cont…  12m
└─ runner-lifecycle  running                                2m
   ├─ rex-runner     queued                                 15m
   └─ runner-cli     queued                                 15m
fix-typo             needs_input  #39 Fix a config typo     1h       agent asked which config key to keep
```

- In a terminal that supports links, click a PR number to open it.
- PR titles shorten first when the terminal is narrow. They disappear before any other column is cut.
  Output that isn't going to a terminal has full titles.
- When the list covers several repos, each repo gets its own labeled tree.
- When a filter leaves out the job another one is stacked on, the child shows it as `← <parent>`.
  Hidden finished jobs aren't marked. Their children move up to the next job in the stack.
- A `WORKER` column names each job's machine when you use a remote server, or when the listed jobs
  belong to more than one machine.

Use [`openmill show`](#openmill-show-id) for a job's Rex session and tab, full PR title and URL, and
worktree.

| Flag               | Description                                                                                      |
| ------------------ | ------------------------------------------------------------------------------------------------ |
| `-a, --all`        | Include `merged`, `cancelled`, and `closed` jobs                                                 |
| `--since <window>` | Keep jobs updated within a duration (`30m`, `2h`, `3d`, `1w`), date (`2026-11-01`), or timestamp |
| `--state <states>` | Show only the listed states (comma-separated or repeated), including finished ones               |
| `--repo <path>`    | Filter to jobs in the git repository containing `<path>`                                         |
| `--json`           | Print `{ "jobs": [...], "hidden": <count> }` as JSON, with timestamps in Unix milliseconds       |

### `openmill watch`

Stream jobs over SSE (`GET /events`) from the local worker's Unix socket and update the table in
place. Accepts the same filter flags as [`openmill ls`](#openmill-ls) (`-a, --all`, `--since`,
`--state`, `--repo`).

In an interactive terminal, select a job and run single-key actions without leaving watch:

| Key                | Action                                               |
| ------------------ | ---------------------------------------------------- |
| `↑` / `↓`, `j`/`k` | Move selection up or down                            |
| `i`, `enter`       | Show or hide the selected job's details              |
| `p`                | Open the selected job's pull request in your browser |
| `r`                | Requeue a `failed` or `needs_input` job              |
| `c`                | Cancel the selected job (prompts `[y/N]` to confirm) |
| `q`, `Ctrl-C`      | Exit                                                 |

The details panel shows the branch, base branch, PR URL and title, worker, runner, agent, model,
effort, dependencies, Rex session and tab, thread, and worktree. It follows the selection as you
move, and `esc` also closes it.

When stdout or stdin is not a terminal, `openmill watch` prints updates without selection or key
actions.

### `openmill show <id>`

Print full details for a job, including its state, target, worktree path, branch, base branch,
dependencies, PR URL and title, runner, agent, model, and effort. A setting the job doesn't have
shows whose default it uses.

To find the job's agent, look at `worker`, the machine it runs on, and `session`, its Rex session
and tab, such as `openmill / app/eng-142`. `attach` is the command that opens it.

| Flag     | Description                                                                              |
| -------- | ---------------------------------------------------------------------------------------- |
| `--runs` | Add the job's run history, oldest first                                                  |
| `--json` | Print the job as JSON, always including its `runs`, with timestamps in Unix milliseconds |

`--runs` lists each `feature`, `followup`, and `restack` run with how long it took, its push gate,
and its result. What triggered a follow-up and why a run stopped go on their own lines:

```text
RUN  KIND      TIME     GATE    RESULT
3    feature   1h 5m    -       done
5    followup  4m       open    failed
  trigger: failing checks lint, test; review; 2 threads
  reason: the agent exited
12   followup  running  closed  -
  trigger: failing checks lint
```

If the latest run hasn't ended, `TIME` shows the job's state, such as `running` or `awaiting_push`.

### `openmill attach <id>`

Open the job's agent session, so you can answer a question or work with the agent. `openmill open`
is the same command. Run it on the job's own machine.

How it opens depends on the job's runner:

- **A session in the runner's own app**, such as a Rex tab: openmill selects the tab and prints its
  session and name. If Rex is showing another session, switch to the printed one.
- **A command**: openmill runs it in the job's worktree, in your terminal, and exits with its status.
- **A URL**: openmill prints it and opens it in your browser.

| Flag            | Description                                                           |
| --------------- | --------------------------------------------------------------------- |
| `--repo <path>` | Look for the job in the repo at this path, not the current directory  |
| `--print`       | Print the command, URL, or location without opening anything          |
| `--json`        | Print the job's `id`, `runner`, and `target` without opening anything |

Run a command that `--print` gives you from the job's worktree, which `--json` has as `target.cwd`.

`attach` returns an error if the job has no session yet, its Rex tab is closed, its runner isn't
available, or it belongs to another worker.

### `openmill cancel <id>`

Cancel the job in openmill. This also interrupts the agent's turn and leaves its tab open, except
that it closes a Pi tab that is waiting for an answer. The job picker asks for confirmation when a
job is running. `openmill cancel <id>` doesn't.

You can cancel a job that runs on another machine. If that machine is offline, its agent keeps
running until its worker reconnects.

### `openmill requeue <id>`

Requeue a `failed` job, or return a `needs_input` job with an open PR to `done`. It returns an error
for an `awaiting_push` job. Push the branch yourself or ask the agent to push it, and openmill
detects the push. Requeueing a job that is waiting for an answer drops its question. If the tab of a
`needs_input` job is closed and it has no PR or is waiting for an answer, requeue reopens the tab
with the same conversation instead. Run that on the job's own machine. A failed job
from [T3 Code](./configuration.md#coming-from-t3-code) can't be requeued. See [Follow-ups and push
gates](./how-it-works.md#follow-ups-and-push-gates).

### `openmill handoff <id> <agent>`

Have another agent (`claude`, `codex`, `pi`, `grok`, or `agy`) continue a `failed` or `needs_input`
job, such as when the first one hit a usage limit. The job keeps its worktree, branch, and PR. In a
terminal, leave out the agent, or both arguments, to pick from a list.

| Flag               | Description                                                    |
| ------------------ | -------------------------------------------------------------- |
| `--model <name>`   | Model for the rest of the job. `default` clears the saved one  |
| `--effort <level>` | Effort for the rest of the job. `default` clears the saved one |

The new agent starts its own session in the same worktree, and its prompt says where to find the old
agent's transcript. It doesn't inherit the job's model or effort. To change only those, name the
job's own agent with `--model` or `--effort`. It resumes its conversation in a new tab.

openmill returns an error for jobs in any other state, adopted jobs it hasn't run yet, and jobs from [T3
Code](./configuration.md#coming-from-t3-code). See [Handing off a
job](./how-it-works.md#handing-off-a-job).

### `openmill needs-input <reason>`

For the agent working on a job, not for you. It records a decision the agent needs from you, and
when the agent's turn ends, the job moves to `needs_input` with that reason instead of `done`.
Every prompt openmill generates tells the agent about it.

```sh
openmill needs-input "Should sessions expire after 1 or 24 hours?"
```

It finds the job from the current directory, which can be anywhere in the job's worktree, and never
prompts. Running it again in the same turn replaces the reason. It exits with code 1 and records
nothing if the reason is blank, the directory isn't in the worktree of exactly one active job, the
worktree is on another branch, the job's agent isn't running a turn, or the worker or server can't
be reached. Unlike other commands, it never starts or restarts the worker. See [Questions from the
agent](./how-it-works.md#questions-from-the-agent).

### `openmill prune`

Delete finished (`merged`, `cancelled`, and `closed`) jobs. For `closed` and `cancelled` jobs, prune
also removes the worktree and local branch, but only when nothing would be lost. It keeps the
worktree when it has uncommitted changes, when the branch has commits not on `origin`, or when the
job's agent is still running a turn, and prints the reason. Prune leaves merged jobs' worktrees
alone, since openmill cleans those up when the PR merges.

A finished job stays when an unfinished job still depends on it, and prune prints which jobs hold it
back. A closed or cancelled job from another machine stays until that machine's worker has cleaned
up its worktree.

| Flag                  | Description                                                                                           |
| --------------------- | ----------------------------------------------------------------------------------------------------- |
| `--older-than <when>` | Only jobs last updated before a duration (`30m`, `2h`, `3d`, `1w`), date (`2026-11-01`), or timestamp |
| `--state <states...>` | Only jobs in these finished states (comma-separated or repeated)                                      |
| `--repo <path>`       | Only jobs in the repo at `<path>`                                                                     |
| `--dry-run`           | List the jobs prune would delete without deleting anything                                            |

## Config and prompt commands

### `openmill config [action]`

Read and update this machine's `~/.openmill/config.json` while jobs are running. The worker doesn't
need to be running, and other machines on the same server aren't affected. Pass `--repo <path>` to
target per-repo overrides under `repos[<absolute-path>]`.

```sh
openmill config list [--repo <path>] [--runner <name>]
openmill config get <key> [--repo <path>] [--runner <name>]
openmill config set <key> <value> [--repo <path>] [--runner <name>]
openmill config unset <key> [--repo <path>] [--runner <name>]
```

Use `--runner <name>` to inspect or edit `agent`, `model` and `effort` in `runners.<name>`
without changing the default runner. Omit it to use the repo or global default. The repo-only
`worktree_setup` command applies across runners when openmill creates the worktree. The old
`rex_worktree_setup` spelling still works with a warning.

`config list --repo` says where each value comes from, including when the repo's own agent clears a
global one. For `agent`, `model`, and `effort`, `config set <key> default` saves `null`, which
clears the inherited value, and `config unset <key>` goes back to inheriting it.

Changing `agent` also removes the `model` and `effort` saved for the old one. `config set` warns if
new jobs would have no agent. The global `runner` is read-only here. Change it with [`openmill
runner`](#openmill-runner-rex). Change servers with [`openmill server`](#server-commands).

On a terminal, `openmill config` (or `openmill config set` with no arguments) opens an editor that
lists every key with its current value. Pick a key, change it, and pick another or choose `Done`.
Inside a git repo it first asks whether to edit the global config or this repo's overrides; pass
`--repo <path>` to skip that question. `openmill config set <key>` prompts for just that key, and
`openmill config unset` with no key lists the keys you can reset. Off a terminal these forms print
help or a usage error.

See [Configuration](./configuration.md) for every config key and default.

### `openmill prompt <action>`

View, override, or reset the configurable workflow instructions for `feature` and `followup` runs.
Pass `--repo <path>` to apply changes to a single repository.

```sh
openmill prompt show [feature|followup] [--repo <path>]
openmill prompt set <feature|followup> [text] [--file <path>] [--repo <path>]
openmill prompt reset <feature|followup> [--repo <path>]
```

Run `openmill prompt edit [feature|followup]` to edit a prompt in `$VISUAL` or `$EDITOR`.

`openmill prompt show` defaults to `feature` and prints whether the active prompt comes from the
built-in default, a global override, or a repo override. `openmill prompt set` accepts inline text,
`--file <path>`, or `-` to read from stdin.

## Runner command

### `openmill runner [rex]`

With no argument, `openmill runner` prints the default runner and its settings, followed by
other configured runners. Pass `--repo <path>` to show or change a repo's default. Switching
runners keeps the settings saved for each one.

| Flag             | Description                                                                                     |
| ---------------- | ----------------------------------------------------------------------------------------------- |
| `--agent <name>` | Default agent: `claude`, `codex`, `pi`, `grok`, or `agy`. Only works with `openmill runner rex` |

`openmill runner rex` asks for an agent if none is configured and you don't pass `--agent`. It
checks Rex, the agent, and the agent's version before it saves anything:

- In a terminal, a failed check lets you try again, choose another agent, or continue and install it
  later.
- Without a terminal, a failed check exits with code 1 and saves nothing.

The change applies to new jobs right away. Unfinished jobs stay on the runner they were added with.
See [Usage](./usage.md#choosing-an-agent).

## Skill command

### `openmill skill <action>`

Print, install, or remove the skill that teaches coding agents to use openmill.

```sh
openmill skill show
openmill skill install [--dir <path>...] [--copy] [--force]
openmill skill uninstall [--dir <path>...]
```

`install` creates `<dir>/openmill`. Without `--dir`, it asks you to pick from `~/.agents/skills`,
`~/.claude/skills`, and `~/.gemini/config/skills`. Without a terminal, `--dir` is required.

By default, `<dir>/openmill` is a symlink into `~/.openmill/current`, so it always matches the
installed release. With `--copy`, or when no installed release has the skill, openmill copies it
instead. `openmill update` refreshes a copy unless you edited it.

`uninstall` removes every skill openmill installed, or only the ones in the directories you pass.

Neither command touches an `openmill` skill that openmill didn't create, or a copy you edited. They
print a warning and exit with code 1.

| Flag           | Description                                                                   |
| -------------- | ----------------------------------------------------------------------------- |
| `--dir <path>` | Skills directory to install into or remove from. Repeat it for several        |
| `--copy`       | Copy the skill instead of linking it (`install` only)                         |
| `--force`      | Delete whatever is at `<dir>/openmill` and install the skill (`install` only) |

## Server commands

The server stores jobs and their dependencies. It's `local` unless you add another one. See [Servers
and workers](./servers.md).

### `openmill server add [name] [ssh]`

Install and start a server on another machine over SSH, save it under `name`, and offer to switch to
it. If it's already running there, this only connects to it. `ssh` is anything `ssh` accepts as a
target, such as `user@host`. Names use lowercase letters, digits, `-`, and `_`.

In a terminal, it asks for whatever you leave out. Without one, both arguments are required, and it
doesn't switch unless you pass `--yes`.

| Flag        | Description                                                       |
| ----------- | ----------------------------------------------------------------- |
| `-y, --yes` | Switch to it without asking, even with active jobs on the old one |

### `openmill server ls`

List `local` and the servers you added, and mark the active one.

### `openmill server use <name>`

Switch this machine to `local` or a server you added, and restart the worker on it. If this machine
has active jobs on the current server, or openmill can't check, it asks first. Without a terminal,
pass `--force`.

### `openmill server status`

Show the active server, whether the worker is connected to it, its version, how many jobs are
running and queued, and which workers are online. It doesn't start anything. While the worker is
stopped, it still checks the `local` server, but not a remote one.

### `openmill server stop`

Stop the active server and this machine's worker. If other machines are connected to the server, it
names them and asks first. Without a terminal, pass `--force`. Running agents keep going in Rex, and
openmill picks them back up when it starts again. To leave the server running, use [`openmill
worker stop`](#openmill-worker-stop).

### `openmill server remove <name>`

Forget a server you added. The server keeps its jobs and data and may still be running. If it's the
active one, openmill switches to `local` first, with the same check as `server use`. Pass `--force`
to skip the question.

## Worker commands

The worker runs the jobs you queue on this machine. Most commands start it if it isn't running.

### `openmill worker status`

Show the worker's version, PID, name, ID, server, socket, and log path. With a remote server, it
also shows the state of the SSH tunnel.

### `openmill worker stop`

Stop the worker. Its server keeps running, `local` or remote, and so do agents in Rex. Use it when
the worker should pick up a new `PATH` or environment variable.

## Setup commands

### `openmill install`

Run the setup wizard to configure the default agent, concurrency, workflow prompts, the optional
[agent skill](#openmill-skill-action), which [server](./servers.md) to use, and the macOS
`Openmill.app` helper. It requires Node, `git`, and `gh`. If Rex or the agent isn't usable, the
wizard asks what to do. With `--yes`, without a terminal, or when setup is already complete, it
warns and finishes with exit code 0.

| Flag            | Description                                              |
| --------------- | -------------------------------------------------------- |
| `--reconfigure` | Rerun the setup wizard even when `setupComplete` is true |
| `-y, --yes`     | Keep the current config without interactive prompts      |

### `openmill doctor`

Check prerequisites and setup: Node version, `git`, the current repo's `origin` remote, `gh auth
status`, the runner, `config.json`, `Openmill.app` on macOS, the worker, and its connection to the
server. If you've added a server, it also checks for `ssh`. Prints the socket and log paths of the
worker and the local server. Exits with code 1 if any check fails.

The runner check covers Rex, the global default agent, and the agent's version, not per-repo
overrides. It warns if no agent is configured.

### `openmill update`

Download and install a release through `install.sh`. With `--version`, it first stops the worker and
the local server. If other machines are connected to that server, it asks first, and without a
terminal it stops with an error.

| Flag              | Description                                                     |
| ----------------- | --------------------------------------------------------------- |
| `--prerelease`    | Pick the latest release across stable and `-rc.<n>` prereleases |
| `--version <tag>` | Install a specific release tag (for example `v0.1.0-rc.1`)      |
| `--force`         | Reinstall even if already on the target version                 |

### `openmill uninstall`

Stop the worker and the local server, and remove installed versions, CLI symlinks, installed agent
skills, and `Openmill.app`. It keeps a copied skill you edited, and leaves remote servers alone. If
other machines are connected to the local server, it asks first. Without a terminal it then needs
`--yes`, and `--purge` needs `openmill server stop --force` first.

| Flag        | Description                                                    |
| ----------- | -------------------------------------------------------------- |
| `--purge`   | Also delete `~/.openmill` (config, database, data)             |
| `-y, --yes` | With `--purge`, delete `~/.openmill` without asking to confirm |

## Environment variables

| Variable              | Description                                                                                   |
| --------------------- | --------------------------------------------------------------------------------------------- |
| `OPENMILL_HOME`       | Override the state directory (defaults to `~/.openmill`)                                      |
| `OPENMILL_DEBUG`      | Set to `1` before starting the worker to log ignored reviews and debug detail                 |
| `OPENMILL_REX_SERVER` | Address of the Rex server to use instead of your default one. Set it before the worker starts |
| `GITHUB_TOKEN`        | Optional GitHub token used by `install.sh` and `openmill update`                              |

See [Usage](./usage.md), [Configuration](./configuration.md), [Installation](./installation.md),
[Servers and workers](./servers.md), and [How it works](./how-it-works.md).
