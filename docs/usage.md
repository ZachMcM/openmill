# Usage

How to choose a runner, queue work with `openmill add`, adopt existing PRs or branches with
`openmill adopt`, stack dependent PRs, run interactive sessions, watch jobs, and customize prompts.

## Choosing a runner

The runner is where new jobs run, `t3` for T3 Code or `rex` for Rex. The agent is what does the work
inside it. They are separate settings:

```sh
openmill runner                      # print the current runner and default agent
openmill runner t3                   # run new jobs in T3 Code
openmill runner rex --agent claude   # run new jobs in Rex with Claude Code
openmill config set agent codex      # change the default agent
```

Rex needs an agent. T3 Code doesn't, because its project settings pick one. If you do set an agent for
T3 Code, set a model too:

```sh
openmill runner t3
openmill config set agent codex
openmill config set model gpt-5
```

These settings are the global defaults. You can override them for one repo or one job:

```sh
openmill config set runner rex --repo .     # run this repo's new jobs in Rex
openmill config set agent codex --repo .    # with Codex
openmill add docs/auth.md --runner t3       # run one job in T3 Code
openmill adopt 42 --runner rex --agent claude
```

A job's flags win over the repo's settings, which win over the global ones. Another runner doesn't
inherit the agent, model, or effort, and another agent doesn't inherit the model or effort. See
[Runner, agent, model, and effort](./configuration.md#runner-agent-model-and-effort).

`openmill runner` checks that the runner works before saving it, and applies the change without a
restart. See [If the runner isn't installed yet](./installation.md#if-the-runner-isnt-installed-yet)
for what happens when the check fails.

A job keeps the runner and agent it was added with. After a switch, openmill tells you how many
unfinished jobs stay on the other runner, and their follow-ups, `open`, and `cancel` still go there.
Keep that runner installed until they finish. To move a job that hasn't started, re-add it with
`--runner`. To move a started job, add `--force` too, which starts it from scratch. openmill refuses
if the job's T3 Code thread is still busy or its worktree holds work that isn't on `origin`.

### Rex jobs

Run `openmill add` or `openmill adopt` in a Rex pane to keep the job in that session, even with
`--repo` or `--batch`. You can close the pane or rename the session. Follow-ups and reopened tabs
still use the same session. Updating an unstarted job or re-adding it with `--force` picks up the
session of the new command.

Jobs use the shared `openmill` session if you run the command outside Rex, the pane can't be found
on openmill's Rex server, or the saved session is gone. Older jobs without a saved session also
use the shared session.

Each job opens a background tab named `<repo folder>/<job id>`, such as `app/eng-142`. Once the
job has a PR, openmill renames the tab to `#<number> <title>`, such as `#57 Add OAuth login`. It
renames the tab again only when the PR or its title changes, so a name you give the tab lasts until
then. A tab opened after the PR exists starts with the PR's name. Rex allows 128 characters, so a
longer name is cut to fit.

You can type to the agent at any time. openmill notices the new turn and waits for it to finish.

- `openmill open <id>` focuses the job's tab, brings the Rex app forward on macOS, and prints the
  session and tab name. If the tab is closed, it reopens the same conversation without starting a
  turn.
- `openmill cancel <id>` interrupts the agent's turn and leaves the agent open in its tab. If Pi is
  waiting for an answer, it closes the tab instead, because dismissing Pi's trust prompt would start
  the job. Cancelling at Antigravity's trust prompt also ends the agent.
- `openmill prune` closes the tabs of closed and cancelled jobs when it removes their worktrees. A
  merged job's tab closes when openmill removes its worktree after the merge.

If the session is full, close a tab in that session before retrying the job.

### Approvals on Rex

Rex jobs start in the most automatic mode that still has a safety check, if the agent has one:

- **Claude Code** runs with `--permission-mode auto`.
- **Codex** asks for approval on request, and its automatic reviewer answers. It runs in the
  workspace sandbox with network access and permission to write the repo's git data, except hooks.
- **Grok Build** runs with `--permission-mode auto`.
- **Antigravity** runs with `--mode auto`.
- **Pi** has no approvals. It runs every command without asking.

When the agent still needs you, for a question, a permission, a sign-in, or a prompt to trust the
repo, the job moves to `needs_input` and you get a notification. Run `openmill open <id>` and answer
in the tab.

Each job runs in a new worktree, which some agents ask you to trust:

- **Antigravity** asks in every new folder. If you already trust the repo in Antigravity, openmill
  trusts the job's worktree for that session, so run `agy` in the repo once before you add jobs.
- **Pi** asks when the repo has project settings, extensions, or skills. Pick "Trust parent folder"
  the first time to cover the repo's later jobs.

T3 Code jobs use whatever approval settings T3 Code has.

## Queueing targets

openmill doesn't use YAML frontmatter, read your markdown files itself, or fetch issues from GitHub,
Linear, Jira, or Notion. Instead, `openmill add` drops the target path, URL, or inline prompt into a
built-in prompt preamble and starts the agent. The agent reads local files from disk, reads GitHub
issues with `gh`, and pulls Linear, Jira, and Notion tickets through the MCP servers you configured
in T3 Code, or in the agent itself for Rex jobs.

| Target type    | Example                                                                              | Derived ID                 |
| -------------- | ------------------------------------------------------------------------------------ | -------------------------- |
| GitHub issue   | `openmill add https://github.com/acme/app/issues/123`                                | `gh-123`                   |
| Linear issue   | `openmill add https://linear.app/acme/issue/ENG-142/oauth-login`                     | `eng-142`                  |
| Jira issue     | `openmill add https://acme.atlassian.net/browse/PLAT-889`                            | `plat-889`                 |
| Local markdown | `openmill add docs/auth.md`                                                          | `auth`                     |
| Notion page    | `openmill add https://www.notion.so/acme/Auth-Spec-1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d` | `auth-spec`                |
| Inline prompt  | `openmill add -p "Add rate limiting to the upload API"`                              | `add-rate-limiting-upload` |
| Bare session   | `openmill add --interactive`                                                         | `session-<4 chars>`        |

Pass `--id <name>` on any target to pick your own ID. If a derived ID collides with an unrelated
job or a leftover local `openmill/<id>` branch, openmill appends `-2`, `-3`, and so on. IDs with
a random suffix get a new suffix on collision. Adding the same local file or GitHub, Linear, or Jira
issue reuses its existing job. For reused IDs and explicit `--id` values, unstarted jobs update in
place and started jobs need `--force`.

You can override defaults for a single job with `--base`, `--runner`, `--agent`, `--model`, and
`--effort`. What they accept depends on the runner:

- **T3 Code.** Without an agent, jobs use the T3 Code project's defaults. `--agent` is `claude`,
  `codex`, `agy`, or any provider instance ID, and needs `--model`. `--effort` needs both.
- **Rex.** `--agent` is `claude`, `codex`, `pi`, `grok`, or `agy`, and defaults to your configured
  agent. With no model or effort from a flag or config, the agent uses its own defaults.

Pass `default` to `--agent`, `--model`, or `--effort` to ignore the configured value for this job.

openmill saves the job's runner, agent, model, and effort when you add it, so later config edits
won't change them. Any other setting you leave out is resolved from config when the job launches, so
config edits made while a job is `queued` still apply. Re-adding an ID that's already running or
finished fails unless you pass `--force`, which replaces the job from scratch.

Pass `--repo <path>` to queue a job for a repo other than the one you're in.

## Stacking dependent PRs

Chain jobs with `--deps <id...>`:

```sh
openmill add https://linear.app/acme/issue/ENG-140/session-store
openmill add https://linear.app/acme/issue/ENG-141/oauth-flow --deps eng-140
openmill add docs/login-ui.md --deps eng-141
```

A dependent job stays `queued` until every dependency has an open draft PR. Once `eng-140` opens a
draft PR, `eng-141` branches from `eng-140`'s branch and targets `eng-140` as its PR base. It
doesn't wait for `eng-140` to merge.

When `eng-140` merges, openmill rebases `eng-141` onto the base branch, force-pushes with lease,
and retargets `eng-141`'s PR. See [How it works](./how-it-works.md) for conflict handling and
restacking details.

### Batch and stack queueing

Queue multiple jobs and their `deps` tree in one command with `--batch <path>`, or pass `--batch -`
to read JSON from stdin:

```sh
openmill add --batch stack.json
cat stack.json | openmill add --batch -
```

The JSON input can be an object with a `jobs` array and optional shared defaults, or a bare array of
job objects:

```json
{
  "base": "main",
  "jobs": [
    { "target": "https://linear.app/acme/issue/ENG-140/session-store" },
    { "target": "https://linear.app/acme/issue/ENG-141/oauth-flow", "deps": ["eng-140"] },
    { "target": "docs/login-ui.md", "deps": ["eng-141"] },
    { "id": "rate-limit", "prompt": "Add rate limiting to POST /login", "deps": ["login-ui"] }
  ]
}
```

Each entry mirrors `openmill add`:

- Target fields: `target` (GitHub, Linear, Jira, or Notion URL, or a local file path resolved
  relative to the current working directory), `prompt`, and `interactive`.
- Identity and graph fields: `id` (auto-derived if omitted) and `deps` (array of dependency job IDs;
  entries can appear in any order and can depend on jobs already in openmill).
- Optional overrides on either the top-level object or individual jobs: `repo`, `base`, `runner`,
  `agent`, `model`, `effort`, and `force`. `null` clears an inherited `agent`, `model`, or `effort`.

CLI flags (`--repo`, `--base`, `--runner`, `--agent`, `--model`, `--effort`, `--force`) apply to
the batch when a job does not set its own value, and override top-level JSON defaults. Passing
`--force` on the CLI forces every job in the batch.

A job that sets another `runner` doesn't get the shared `agent`, `model`, or `effort`, and a job that
sets another `agent` doesn't get the shared `model` or `effort`. In this batch, `docs` runs in T3 Code
with its project defaults, and `api` runs Claude Code with its own default model:

```json
{
  "runner": "rex",
  "agent": "codex",
  "model": "gpt-5",
  "jobs": [
    { "id": "auth", "target": "docs/auth.md" },
    { "id": "api", "target": "docs/api.md", "agent": "claude" },
    { "id": "docs", "prompt": "Fix the broken links in docs/", "runner": "t3" }
  ]
}
```

openmill validates the JSON schema, unknown keys, target files, duplicate IDs, started-job
conflicts, and the combined dependency DAG up front. If anything fails, it queues no jobs and leaves
existing jobs unchanged. When validation passes, openmill writes the entire batch in one transaction
and prints each job's action, ID, and dependencies.

## Adopting an existing PR or branch

Bring work you started outside openmill into the queue with `openmill adopt`:

```sh
openmill adopt https://github.com/acme/app/pull/42
openmill adopt #42 --id oauth
openmill adopt feat/login-ui --deps oauth
openmill adopt                           # adopt the branch checked out in this directory
```

Pass a GitHub PR URL, a PR number, or a branch name, or omit the argument to adopt your current
branch. openmill derives a job ID from the branch name (stripping any `openmill/` prefix) unless
you pass `--id`.

If the target has an open same-repo PR, the job starts in `done`:

- The PR watcher tracks its checks, reviews, and mergeability right away, and triggers review or CI
  follow-ups using your `review_push` and `ci_push` settings.
- Other jobs can stack on it immediately with `openmill add ... --deps <id>`.
- If the PR targets another tracked job's branch and you omit `--deps`, openmill links that parent
  job automatically. When the parent merges, openmill rebases and retargets the adopted PR.
- On T3 Code, openmill attaches an existing thread if it's on the PR's branch. Otherwise, and always
  on Rex, it only starts an agent when a follow-up or conflicting restack needs one.

If you adopt a branch that doesn't have an open PR yet, the job starts in `needs_input` and waits
for a PR on that branch. Once you open a PR on GitHub, openmill promotes the job to `done`, starts
watching it, and unblocks any queued children that depend on it. Fork PRs, closed or merged PRs,
and the repo's default branch can't be adopted.

openmill never takes over your own checkout of an adopted branch. Restacks and follow-ups run in a
worktree openmill or T3 Code creates, so switch your checkout off the branch before they need to
run. If it's still checked out, the job moves to `needs_input` with a message saying where.

## Interactive mode

Pass `--interactive` when you want to drive the agent yourself. It derives an ID from any paired
target, or generates `session-<4 chars>` when run with no target (pass `--id <name>` to pick your
own):

```sh
openmill add --interactive --id billing-migration --deps eng-141
```

openmill creates the stacked git worktree and starts a T3 Code thread or Rex tab without the
automatic PR workflow instructions. Open it with `openmill open billing-migration` and work in it as
usual. Once you open a draft PR on that branch, openmill picks it up automatically, watches CI and
reviews, runs follow-ups, and unblocks any jobs that depend on `billing-migration`.

## Watching and managing jobs

The first command that needs the background server starts it automatically. State lives in
`~/.openmill`, or in `OPENMILL_HOME` when set.

```sh
openmill ls                             # fast one-shot tree of active jobs
openmill ls --all                       # include merged, cancelled, and closed jobs
openmill ls --since 2d --state failed   # failed jobs updated in the last 2 days
openmill ls --repo .                    # jobs in the current git repo
openmill ls --json                      # the same list as JSON, for scripts and agents
openmill watch                          # live interactive terminal view over SSE
openmill show eng-142                   # worktree, branch, PR, and runner details
openmill show eng-142 --runs            # also list every run, its trigger, and its result
openmill show eng-142 --json            # job details and run history as JSON
openmill open eng-142                   # open the job's T3 Code thread or Rex tab
openmill cancel eng-142                 # cancel the job, and interrupt its turn on Rex
openmill requeue eng-142                # retry a failed job, or a needs_input job with an open PR
openmill prune --dry-run                # list the finished jobs prune would delete
openmill prune --older-than 1w          # delete finished jobs untouched for a week
```

`openmill ls` and `openmill watch` draw each job under the one it's stacked on, with its state, PR
number and title, last update, and reason. A narrow terminal shortens the titles first. For the
thread, worktree, and full PR title and URL, run `openmill show <id>` or press `i` in watch.

Plain `openmill ls` hides `merged`, `cancelled`, and `closed` jobs and reports how many it hid.
`openmill watch` accepts the same filter flags as `openmill ls`, subscribes to the server's SSE
stream (`GET /events`) on the Unix socket, updates in place as jobs transition, and reconnects if
the server restarts. In a terminal, move through jobs with `↑`/`↓` or `j`/`k`, then press `i` or
`enter` to show the job's details, `o` to open the T3 Code thread or Rex tab, `p` to open the PR, `r`
to requeue, `c` to cancel (with confirmation), or `q` to exit.

`openmill cancel <id>` interrupts the turn of a Rex job. It can't interrupt a T3 Code turn, so if one is
still running, it prints the thread link and you stop it in T3 Code.

`openmill prune` deletes finished jobs and removes the worktrees and branches of closed and
cancelled jobs when nothing would be lost. See [CLI reference](cli.md#openmill-prune).

## Agent skill

openmill comes with a skill that teaches a coding agent to queue, stack, and manage jobs, so you can
ask an agent to hand work to openmill. The setup wizard offers to install it. To install it later,
or pick the directory yourself:

```sh
openmill skill install                          # choose from the common directories
openmill skill install --dir ~/.agents/skills   # install without prompting
openmill skill uninstall
```

An installed release links the skill to the current version, so `openmill update` updates it too. See
[CLI reference](./cli.md#openmill-skill-action).

## Bot reviewers

openmill ignores bot reviewers such as Copilot or CodeRabbit until you add their logins to
[`trusted_bots`](./configuration.md#editing-config-from-the-cli). See
[How it works](./how-it-works.md#pr-watching) for which reviewers openmill trusts.

## Customizing prompts

openmill splits every run prompt into two parts:

1. A built-in context preamble with the target, target-specific read instructions for files and
   tickets, branch and base branch details, and PR threads or failing checks on follow-ups. On T3 Code,
   it also asks the agent to name its thread after the PR.
2. Configurable workflow instructions for `feature` and `followup` runs.

Inspect and edit instructions globally or per repo:

```sh
openmill prompt show feature
openmill prompt set feature "Follow Conventional Commits and run pnpm check." --repo .
openmill prompt set followup --file ./followup-instructions.md
openmill prompt reset feature --repo .
```

See [CLI reference](./cli.md) for every flag, [Configuration](./configuration.md) for
`~/.openmill/config.json`, [Installation](./installation.md) for setup, and
[How it works](./how-it-works.md) for the full lifecycle.
