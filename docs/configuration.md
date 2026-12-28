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
- `base`
- `concurrency`
- `trusted_bots`
- `review_push`
- `ci_push`
- `followup_attempts`
- `prompts` (`feature` and `followup`)

Set a repo's runner with `openmill config set runner <t3|rex> --repo <path>`. The global runner is
still changed with `openmill runner`.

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
