# Configuration

All configuration lives in a single root file at `~/.openmill/config.json` (or
`$OPENMILL_HOME/config.json`). openmill never writes config files inside your repos, so there's
no `.gitignore` churn in company repos.

The file belongs to this machine. If you [share a server](./servers.md) with other machines, each
one keeps its own config, and a job uses the config of the machine that queued it.

Whenever openmill writes `config.json`, it writes `~/.openmill/config.schema.json` beside it and
sets `"$schema": "./config.schema.json"` at the top of `config.json`. Editors that support JSON
Schema give autocomplete and inline validation automatically.

## Minimal config

New jobs need an agent, which uses its own default model and effort:

```json
{ "runner": "rex", "runners": { "rex": { "agent": "codex" } } }
```

`openmill runner rex --agent codex` writes these settings for you. The top-level `runner` selects
the default. Each entry in `runners` keeps its settings when you switch defaults.

## Example config

```json
{
  "$schema": "./config.schema.json",
  "setupComplete": true,
  "runner": "rex",
  "runners": { "rex": { "agent": "claude", "model": "opus" } },
  "concurrency": 2,
  "notify_desktop": true,
  "trusted_bots": [],
  "review_push": "wait",
  "ci_push": "auto",
  "followup_attempts": 3,
  "prompts": {
    "feature": "Follow the repo style guide and keep diffs minimal."
  },
  "repos": {
    "/Users/you/Projects/app": {
      "runners": { "rex": { "agent": "codex", "model": "gpt-5", "effort": "high" } },
      "base": "main",
      "worktree_setup": "pnpm install --frozen-lockfile",
      "concurrency": 2,
      "trusted_bots": ["coderabbitai[bot]"],
      "review_push": "auto",
      "ci_push": "auto",
      "followup_attempts": 5,
      "prompts": {
        "feature": "Follow Conventional Commits and run pnpm check."
      }
    }
  }
}
```

## Global keys

| Key                 | Default  | Meaning                                                                                      |
| ------------------- | -------- | -------------------------------------------------------------------------------------------- |
| `setupComplete`     | `false`  | Set to `true` after `openmill install` completes so future updates skip the wizard           |
| `workerName`        | hostname | What other machines on the same server call this one                                         |
| `activeServer`      | `local`  | The server to use. Change it with [`openmill server use`](./cli.md#openmill-server-use-name) |
| `servers`           | `{}`     | Servers you added with `openmill server add`, as `{ "<name>": { "ssh": "user@host" } }`      |
| `runner`            | `rex`    | Where new jobs run. `rex` is the only runner                                                 |
| `runners`           | `{}`     | Defaults for each runner, keyed by name                                                      |
| `concurrency`       | `2`      | Maximum jobs running at once. `needs_input` jobs don't count                                 |
| `notify_desktop`    | `true`   | Enable native desktop notifications (`Openmill.app` on macOS, `notify-send` on Linux)        |
| `trusted_bots`      | `[]`     | Bot GitHub logins whose reviews and comments trigger follow-ups                              |
| `review_push`       | `wait`   | `wait` or `auto` for pushes from review follow-ups and conflict reconciliation runs          |
| `ci_push`           | `auto`   | `wait` or `auto` for pushes from CI follow-ups                                               |
| `followup_attempts` | `3`      | Consecutive follow-up or conflict runs on the same issue before moving to `needs_input`      |
| `prompts`           | `{}`     | Global instruction overrides for `feature` and `followup` runs                               |
| `repos`             | `{}`     | Per-repo overrides keyed by absolute git repository root path                                |

## Runner, agent, model, and effort

In `config.json`, put `agent`, `model` and `effort` under `runners.<name>` globally or in a repo
entry. A job uses the selected runner's block at both levels, even when `--runner` overrides the
default. Flags and batch JSON still use the individual keys. A runner that runs an agent directly
has no `agent` key.

openmill reads legacy flat Rex settings into the matching block and renames `rex_worktree_setup`
to `worktree_setup`. Existing nested values win, including `null`. The next config write saves the
new format. See [Coming from T3 Code](#coming-from-t3-code) for files without a named runner.

**Before upgrading**, save a copy of `config.json` if you may need to roll back. Installation
can rewrite the file. Older releases read only flat settings. To downgrade, stop the worker
and restore the old file before starting the older release. Without a backup, move the fields
from `runners.rex` back to their parent scope globally and in each repo, keep `runner` set to
`rex` globally, and rename each `worktree_setup` to `rex_worktree_setup`. Remove the migrated
Rex blocks so they won't override later flat edits when you upgrade again.

| Setting  | Value                                                                             |
| -------- | --------------------------------------------------------------------------------- |
| `runner` | `rex`, the only runner                                                            |
| `agent`  | Required, here or on each job. `claude`, `codex`, `pi`, `grok`, or `agy`          |
| `model`  | Optional. Any model name the agent accepts. Without one, the agent uses its own   |
| `effort` | Optional. Any effort level the agent accepts. Without one, the agent uses its own |

openmill doesn't keep a list of models or check their names. It passes `model` and `effort` along as
you typed them.

openmill rejects a Rex job that ends up without an agent. `openmill config set` only warns, because you
may still be setting the other keys.

### Inheriting and resetting

Settings come from these places, and later ones win:

1. The global keys.
2. The repo's entry under `repos`.
3. For a batch, its top-level JSON settings, then your command-line flags.
4. The job's own flags, or its own entry in a batch.

A setting you leave out is inherited, with these exceptions:

- Changing the **agent** clears the inherited model and effort.
- Changing the **model** keeps the effort.

Repeating the inherited value clears nothing. Settings given together with the change still apply. With
this config, jobs in `app` run Codex with its default model and effort, not `opus`:

```json
{
  "runner": "rex",
  "runners": { "rex": { "agent": "claude", "model": "opus", "effort": "high" } },
  "repos": {
    "/Users/you/Projects/app": { "runners": { "rex": { "agent": "codex" } } }
  }
}
```

To go back to the agent's own default without changing the agent, use `null` in JSON or `default` on
the command line. This works for `agent`, `model`, and `effort`:

```sh
openmill add docs/auth.md --model default        # one job without the configured model
openmill config set effort default --repo .      # saves null, so the repo ignores the global effort
openmill config unset effort --repo .            # removes the key, so the repo inherits it again
```

`openmill config set`, `openmill config unset`, and `openmill runner` follow the same rules when
they edit the file. If you change an agent, they also remove the model and effort saved for the old
one in the same place, and say which. Set the agent before the model and effort. A global change
doesn't touch repo entries, so if a repo sets only a `model`, set its `agent` too.

## Per-repo overrides

Each entry under `repos` is keyed by the repository's absolute path and merges over the global
defaults. A repo entry can override:

- `runner` and `runners.<name>` (see [how they reset](#inheriting-and-resetting))
- `base` (per repo only)
- `worktree_setup` (per repo only, see [Worktree setup](#worktree-setup))
- `concurrency`
- `trusted_bots`
- `review_push`
- `ci_push`
- `followup_attempts`
- `prompts` (`feature` and `followup`)

`openmill config set runner rex --repo <path>` sets a repo's runner. The global one is set with
`openmill runner`.

## Worktree setup

This command applies whenever openmill creates the worktree. Runners that manage their own worktrees skip it.

A new worktree has only the files in git, so it has no `node_modules` or local `.env`. Set
`worktree_setup` to a shell command that adds what your agents need:

```sh
openmill config set worktree_setup "pnpm install --frozen-lockfile" --repo .
openmill config set worktree_setup \
  'cp "$OPENMILL_REPO_PATH/.env" .env && pnpm install --frozen-lockfile' --repo .
openmill config unset worktree_setup --repo .
```

Use single quotes when the command has variables, so your shell doesn't expand them first.

openmill runs the command with `sh -c` in the new worktree, before it opens the agent's tab. The
command gets the worker's environment plus:

| Variable                 | Value                                   |
| ------------------------ | --------------------------------------- |
| `OPENMILL_REPO_PATH`     | Your main checkout of the repo          |
| `OPENMILL_WORKTREE_PATH` | The new worktree, also the working path |
| `OPENMILL_BRANCH`        | The job's branch                        |
| `OPENMILL_JOB_ID`        | The job's ID                            |

- **When it runs.** Once per worktree. Follow-ups and reopened tabs don't run it again, unless the
  worktree was deleted and openmill had to recreate it. Worktrees that existed before you set the
  command don't run it.
- **Failures.** If the command exits with an error or takes longer than 5 minutes, the job moves to
  `failed` with the end of the output as the reason, and no agent starts. `~/.openmill/worker.log`
  has more of the output. After you fix the problem, `openmill requeue <id>` runs the command again.
- **Background processes.** openmill waits until everything holding the command's output has exited,
  so redirect the output of anything you leave running, such as `my-daemon >/dev/null 2>&1 &`.
- **Stopping the worker.** `openmill worker stop` also stops a running setup and fails its job.
  Requeue the job to run setup again.
- **Generated files.** Make sure git ignores whatever the command creates. Otherwise openmill treats
  the worktree as having uncommitted changes, which blocks follow-ups and cleanup.

The command can only come from your own `config.json`. openmill never reads one from the repo,
because then any branch you check out could run code on your machine. A command that runs the repo's
own code, such as an install with lifecycle scripts, still trusts the branch it runs on.

## Editing config from the CLI

Read and update keys without editing JSON by hand. Changes take effect immediately for new turns:

```sh
openmill config list --runner rex
openmill config get concurrency
openmill config set concurrency 3
openmill config unset concurrency
openmill config set review_push auto --repo .
openmill config set agent codex --repo .
openmill config set model opus --repo .
openmill config set trusted_bots "coderabbitai[bot],copilot-pull-request-reviewer[bot]" --repo .
```

Run `openmill config` on its own to pick keys and values from a menu instead. See
[CLI reference](./cli.md#openmill-config-action).

When you pass `--repo <path>`, openmill resolves the path to the git repository root and reads or
writes under `repos[<root>]`.

## Editing prompts

Manage `feature` and `followup` workflow instructions globally or per repo:

```sh
openmill prompt show feature
openmill prompt show followup --repo .
openmill prompt set feature "Run pnpm check before committing." --repo .
openmill prompt set followup --file ./followup.md
openmill prompt reset feature --repo .
```

Prompt overrides only change the workflow instructions section. openmill always generates the
context preamble itself, including target-specific read instructions for local files and tickets,
the branch and base branch, how to ask you a question, PR review or CI details, and whether to push.

The default `followup` prompt only changes code. It tells the agent not to comment on GitHub, reply
to review threads, or resolve them. If you want the agent to reply, say so in your own `followup`
prompt.

## Migrating from provider

Older versions called the agent a `provider` on jobs and an `agent` in config. It's now `agent`
everywhere:

| Before                                   | Now                                                        |
| ---------------------------------------- | ---------------------------------------------------------- |
| `--provider <name>` on `add` and `adopt` | `--agent <name>`. `--provider` still works, with a warning |
| `"provider"` in batch JSON               | `"agent"`. A batch that still has `provider` is rejected   |
| `provider` in `openmill show --json`     | `agent`                                                    |

## Coming from T3 Code

Earlier versions ran jobs in T3 Code by default. New jobs can't use it, and `t3` is rejected as a
runner everywhere: `openmill runner`, `--runner`, batch JSON, and config.

openmill cleans up an old `config.json` when it reads it, and saves the result the next time it
writes the file:

- For flat settings, if the global `runner` is `t3` or missing, it becomes `rex`, and the global `agent`, `model`, and
  `effort` are removed. Repos that don't set `runner` were on T3 Code too, so theirs are also
  removed.
- If a repo's `runner` is `t3`, its `runner`, `agent`, `model`, and `effort` are removed, so it
  inherits the global ones.
- An `agent` that isn't one of the supported names, such as a T3 Code provider instance ID, is
  removed with the `model` and `effort` beside it.

Rex settings and every other key stay as they are. openmill doesn't pick an agent for you, so set
one with `openmill config set agent <name>`.

T3 Code jobs stay in `openmill ls --all` and `openmill show`, with their saved model
and a link to the thread if one was saved. openmill can't open their threads or run follow-ups and
restacks for them any more, and it keeps their worktrees. You can't requeue a failed one. Add its
target again with the same `--id` and `--force` to start it over in Rex.

See [CLI reference](./cli.md), [Usage](./usage.md), [Installation](./installation.md), [Servers and
workers](./servers.md), and [How it works](./how-it-works.md).
