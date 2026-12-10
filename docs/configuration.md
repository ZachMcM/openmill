# Configuration

All configuration lives in a single root file at `~/.openmill/config.json` (or
`$OPENMILL_HOME/config.json`). openmill never writes config files inside your repositories, so
there is no `.gitignore` churn in company repos.

Whenever openmill writes `config.json`, it writes `~/.openmill/config.schema.json` beside it and
sets `"$schema": "./config.schema.json"` at the top of `config.json`. Editors that support JSON
Schema give autocomplete and inline validation automatically.

## Example config

```json
{
  "$schema": "./config.schema.json",
  "setupComplete": true,
  "concurrency": 2,
  "provider": "claudeAgent",
  "model": "claude-opus-5-5",
  "effort": "medium",
  "notify_desktop": true,
  "trusted_bots": [],
  "review_push": "wait",
  "ci_push": "auto",
  "followup_attempts": 3,
  "skills": {
    "method": "symlink",
    "targets": ["claude", "codex", "antigravity"]
  },
  "prompts": {
    "feature": "Follow the repo style guide and keep diffs minimal."
  },
  "repos": {
    "/Users/you/Projects/app": {
      "base": "main",
      "concurrency": 2,
      "provider": "claudeAgent",
      "model": "claude-opus-5-5",
      "effort": "high",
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

| Key                 | Default  | Meaning                                                                                                                           |
| ------------------- | -------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `setupComplete`     | `false`  | Set to `true` after `openmill install` completes so future updates skip the wizard                                                |
| `concurrency`       | `2`      | Maximum jobs running at once. `needs_input` jobs do not count                                                                     |
| `provider`          | unset    | Default T3 Code provider selected during `openmill install`                                                                       |
| `model`             | unset    | Default model passed to T3 Code. When unset, T3 Code uses the provider's default                                                  |
| `effort`            | `medium` | Reasoning effort level supported by the provider and model                                                                        |
| `notify_desktop`    | `true`   | Enable native desktop notifications (`Openmill.app` on macOS, `notify-send` on Linux)                                             |
| `trusted_bots`      | `[]`     | Bot GitHub logins whose reviews and comments trigger follow-ups                                                                   |
| `review_push`       | `wait`   | `wait` or `auto` for pushes from review follow-ups and conflict reconciliation runs                                               |
| `ci_push`           | `auto`   | `wait` or `auto` for pushes from CI follow-ups                                                                                    |
| `followup_attempts` | `3`      | Consecutive follow-up or conflict runs on the same issue before moving to `needs_input`                                           |
| `skills`            | object   | `openmill-verify` skill install settings: `method` (`"symlink"` or `"copy"`) and `targets` (`["claude", "codex", "antigravity"]`) |
| `prompts`           | `{}`     | Global instruction overrides for `feature` and `followup` runs                                                                    |
| `repos`             | `{}`     | Per-repo overrides keyed by absolute git repository root path                                                                     |

## Per-repo overrides

Each entry under `repos` is keyed by the repository's absolute path and merges over the global
defaults. A repo entry can override:

- `base`
- `concurrency`
- `provider`
- `model`
- `effort`
- `trusted_bots`
- `review_push`
- `ci_push`
- `followup_attempts`
- `prompts` (`feature` and `followup`)

## Editing config from the CLI

Read and update keys without editing JSON by hand. Changes take effect immediately for new turns:

```sh
openmill config list
openmill config get concurrency
openmill config set concurrency 3
openmill config unset model
openmill config set effort high --repo .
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

Prompt overrides only change the workflow instructions section. The context preamble (target path,
URL, or inline prompt, branch name, base branch, and PR review/CI details) is always generated by
openmill.

See [CLI reference](./cli.md), [Usage](./usage.md), [Installation](./installation.md), and
[How it works](./how-it-works.md).
