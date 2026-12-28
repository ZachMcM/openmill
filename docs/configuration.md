# Configuration

All configuration lives in a single root file at `~/.openmill/config.json` (or
`$OPENMILL_HOME/config.json`). openmill never writes config files inside your repos, so there's
no `.gitignore` churn in company repos.

Whenever openmill writes `config.json`, it writes `~/.openmill/config.schema.json` beside it and
sets `"$schema": "./config.schema.json"` at the top of `config.json`. Editors that support JSON
Schema give autocomplete and inline validation automatically.

## Minimal config

T3 Code needs only a runner. Its project settings pick the agent, model, and effort:

```json
{ "runner": "t3" }
```

Rex also needs an agent, which uses its own default model and effort:

```json
{ "runner": "rex", "agent": "codex" }
```

`openmill runner t3` and `openmill runner rex --agent codex` write these for you.

## Example config

```json
{
  "$schema": "./config.schema.json",
  "setupComplete": true,
  "runner": "rex",
  "agent": "claude",
  "model": "opus",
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
      "agent": "codex",
      "model": "gpt-5",
      "effort": "high",
      "base": "main",
      "rex_worktree_setup": "pnpm install --frozen-lockfile",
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

| Key                 | Default | Meaning                                                                                        |
| ------------------- | ------- | ---------------------------------------------------------------------------------------------- |
| `setupComplete`     | `false` | Set to `true` after `openmill install` completes so future updates skip the wizard             |
| `runner`            | `t3`    | Where new jobs run, `t3` or `rex`. Change it with `openmill runner`, not `openmill config set` |
| `agent`             | unset   | Default agent for new jobs. Required on Rex. On T3 Code, it needs a `model`                    |
| `model`             | unset   | Default model for new jobs                                                                     |
| `effort`            | unset   | Default effort for new jobs. On T3 Code, it needs an `agent` and a `model`                     |
| `concurrency`       | `2`     | Maximum jobs running at once. `needs_input` jobs don't count                                   |
| `notify_desktop`    | `true`  | Enable native desktop notifications (`Openmill.app` on macOS, `notify-send` on Linux)          |
| `trusted_bots`      | `[]`    | Bot GitHub logins whose reviews and comments trigger follow-ups                                |
| `review_push`       | `wait`  | `wait` or `auto` for pushes from review follow-ups and conflict reconciliation runs            |
| `ci_push`           | `auto`  | `wait` or `auto` for pushes from CI follow-ups                                                 |
| `followup_attempts` | `3`     | Consecutive follow-up or conflict runs on the same issue before moving to `needs_input`        |
| `prompts`           | `{}`    | Global instruction overrides for `feature` and `followup` runs                                 |
| `repos`             | `{}`    | Per-repo overrides keyed by absolute git repository root path                                  |

## Runner, agent, model, and effort

These four settings are separate, flat keys. They mean the same thing in `config.json`, in batch JSON,
and as flags on `openmill add` and `openmill adopt`.

| Setting  | T3 Code                                                                 | Rex                                                 |
| -------- | ----------------------------------------------------------------------- | --------------------------------------------------- |
| `agent`  | Optional. `claude`, `codex`, `agy`, or any T3 Code provider instance ID | Required. `claude`, `codex`, `pi`, `grok`, or `agy` |
| `model`  | Required with an agent. Leave it out without one                        | Optional                                            |
| `effort` | Optional. Needs an agent and a model                                    | Optional                                            |

Whatever you leave out uses the native default. On T3 Code that's the project's settings, and on Rex
it's the agent's own. openmill doesn't keep a list of models or check their names. It passes `model`
and `effort` along as you typed them, so use the names your runner or agent accepts.

To use a second Claude account or another custom provider in T3 Code, pass its provider instance ID as
the agent:

```sh
openmill add docs/auth.md --runner t3 --agent claude-work --model claude-opus-5-6
```

openmill checks the combination when you add a job and rejects one the runner can't use.
`openmill config set` only warns, because you may still be setting the other keys.

### Inheriting and resetting

Settings come from these places, and later ones win:

1. The global keys.
2. The repo's entry under `repos`.
3. For a batch, its top-level JSON settings, then your command-line flags.
4. The job's own flags, or its own entry in a batch.

A setting you leave out is inherited, with these exceptions:

- Changing the **runner** clears the inherited agent, model, and effort.
- Changing the **agent** clears the inherited model and effort.
- Changing the **model** keeps the effort.

Repeating the inherited value clears nothing. Settings given together with the change still apply. With
this config, jobs in `app` run Codex with its default model and effort, not `opus`:

```json
{
  "runner": "rex",
  "agent": "claude",
  "model": "opus",
  "effort": "high",
  "repos": {
    "/Users/you/Projects/app": { "agent": "codex" }
  }
}
```

To go back to the native default without changing the runner or agent, use `null` in JSON or `default`
on the command line. This works for `agent`, `model`, and `effort`:

```sh
openmill add docs/auth.md --model default        # one job without the configured model
openmill config set effort default --repo .      # saves null, so the repo ignores the global effort
openmill config unset effort --repo .            # removes the key, so the repo inherits it again
```

`openmill config set`, `openmill config unset`, and `openmill runner` follow the same rules when they
edit the file. If you change a runner or agent, they also remove the settings saved for the old one in
the same place, and say which. Set the keys in the order runner, agent, model, effort. A global change
doesn't touch repo entries, so if a repo sets only a `model`, set its `agent` too.

## Per-repo overrides

Each entry under `repos` is keyed by the repository's absolute path and merges over the global
defaults. A repo entry can override:

- `runner`, `agent`, `model`, and `effort` (see [how they reset](#inheriting-and-resetting))
- `base` (per repo only)
- `rex_worktree_setup` (per repo only, see [Rex worktree setup](#rex-worktree-setup))
- `concurrency`
- `trusted_bots`
- `review_push`
- `ci_push`
- `followup_attempts`
- `prompts` (`feature` and `followup`)

Set a repo's runner with `openmill config set runner <t3|rex> --repo <path>`. The global runner is
still changed with `openmill runner`.

## Rex worktree setup

A new Rex worktree has only the files in git, so it has no `node_modules` or local `.env`. Set
`rex_worktree_setup` to a shell command that adds what your agents need:

```sh
openmill config set rex_worktree_setup "pnpm install --frozen-lockfile" --repo .
openmill config set rex_worktree_setup \
  'cp "$OPENMILL_REPO_PATH/.env" .env && pnpm install --frozen-lockfile' --repo .
openmill config unset rex_worktree_setup --repo .
```

Use single quotes when the command has variables, so your shell doesn't expand them first.

openmill runs the command with `sh -c` in the new worktree, before it opens the agent's tab. The
command gets the server's environment plus:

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
  `failed` with the end of the output as the reason, and no agent starts. `~/.openmill/server.log`
  has more of the output. After you fix the problem, `openmill requeue <id>` runs the command again.
- **Background processes.** openmill waits until everything holding the command's output has exited,
  so redirect the output of anything you leave running, such as `my-daemon >/dev/null 2>&1 &`.
- **Stopping the server.** `openmill server stop` also stops a running setup and fails its job.
  Requeue the job to run setup again.
- **Generated files.** Make sure git ignores whatever the command creates. Otherwise openmill treats
  the worktree as having uncommitted changes, which blocks follow-ups and cleanup.
- **Rex only.** T3 Code creates its own worktrees and has its own setup scripts, so its jobs ignore
  this key.

The command can only come from your own `config.json`. openmill never reads one from the repo,
because then any branch you check out could run code on your machine. A command that runs the repo's
own code, such as an install with lifecycle scripts, still trusts the branch it runs on.

## Editing config from the CLI

Read and update keys without editing JSON by hand. Changes take effect immediately for new turns:

```sh
openmill config list
openmill config get concurrency
openmill config set concurrency 3
openmill config unset concurrency
openmill config set review_push auto --repo .
openmill config set runner rex --repo .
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
the branch and base branch, PR review or CI details, and whether to push.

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

Existing jobs keep their settings. Check these if you already have a config:

- **T3 Code jobs now use `agent`.** They used to ignore it. If you have `agent` set without a `model`,
  new T3 Code jobs are rejected. Set a model, or run `openmill config set agent default`.
- **T3 Code provider instance IDs still work.** `claude` and `agy` are now short for T3 Code's
  `claudeAgent` and `antigravity`, and any other name is passed through. `claudeAgent` and `claude`
  start the same agent, but openmill treats switching between them as changing the agent.
- **Settings no longer follow you to another runner or agent.** For example, if T3 Code is your
  default, `--runner rex` needs `--agent` too.

See [CLI reference](./cli.md), [Usage](./usage.md), [Installation](./installation.md), and
[How it works](./how-it-works.md).
