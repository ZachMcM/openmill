# Configuration

All configuration lives in a single root file at `~/.openmill/config.json` (or
`$OPENMILL_HOME/config.json`). openmill never writes config files inside your repos, so there's
no `.gitignore` churn in company repos.

Whenever openmill writes `config.json`, it writes `~/.openmill/config.schema.json` beside it and
sets `"$schema": "./config.schema.json"` at the top of `config.json`. Editors that support JSON
Schema give autocomplete and inline validation automatically.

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
| `agent`             | unset   | Default agent for Rex jobs, `claude`, `codex`, `pi`, `grok`, or `agy`                          |
| `model`             | unset   | Default model for new jobs                                                                     |
| `effort`            | unset   | Default effort for new jobs. On T3 Code, only jobs with a `--provider` use it                  |
| `concurrency`       | `2`     | Maximum jobs running at once. `needs_input` jobs don't count                                   |
| `notify_desktop`    | `true`  | Enable native desktop notifications (`Openmill.app` on macOS, `notify-send` on Linux)          |
| `trusted_bots`      | `[]`    | Bot GitHub logins whose reviews and comments trigger follow-ups                                |
| `review_push`       | `wait`  | `wait` or `auto` for pushes from review follow-ups and conflict reconciliation runs            |
| `ci_push`           | `auto`  | `wait` or `auto` for pushes from CI follow-ups                                                 |
| `followup_attempts` | `3`     | Consecutive follow-up or conflict runs on the same issue before moving to `needs_input`        |
| `prompts`           | `{}`    | Global instruction overrides for `feature` and `followup` runs                                 |
| `repos`             | `{}`    | Per-repo overrides keyed by absolute git repository root path                                  |

## Runner, agent, model, and effort

Each new job takes these settings from the first place that has them:

1. The flags `--runner`, `--provider`, `--model`, and `--effort` on `openmill add` or
   `openmill adopt`.
2. The repo's entry under `repos`.
3. The global keys.

If none of them sets a provider or model, T3 Code jobs use the project settings in T3 Code, and Rex
agents use their own model and effort defaults. A Rex job needs an agent from `--provider` or
`agent`. T3 Code jobs never use `agent`.

`model` and `effort` go with the configured runner and agent. A job that picks another runner with
`--runner`, or another Rex agent with `--provider`, doesn't get them. A repo entry inherits every
key it doesn't set, so if a repo changes `runner` or `agent` and you have a global `model` or
`effort`, set those for the repo too.

## Per-repo overrides

Each entry under `repos` is keyed by the repository's absolute path and merges over the global
defaults. A repo entry can override:

- `runner`, `agent`, `model`, and `effort`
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

See [CLI reference](./cli.md), [Usage](./usage.md), [Installation](./installation.md), and
[How it works](./how-it-works.md).
