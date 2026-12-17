<p><img src="assets/logo.svg" alt="openmill" width="96" height="96" /></p>

# openmill

A local job runner for coding agents, built on T3 Code.

Queue a GitHub issue, Linear ticket, Jira ticket, Notion page, local markdown file, or inline
prompt. Chain related tasks with `--deps`. openmill spins up stacked git worktrees, starts T3 Code
threads, watches GitHub PRs, runs CI and review follow-ups, and sends native desktop notifications
when a PR needs your attention.

Everything runs on your machine. There's no hosted service, no repo-level config file, and no
`.gitignore` churn.

## What is T3 Code?

[T3 Code](https://t3.codes) is a desktop app and CLI (`t3`) for running coding agents such as
Claude Code and Codex in threads. openmill doesn't run agents itself. It starts T3 Code threads,
polls them, and handles the git, GitHub, and notification work around them.

openmill never calls the GitHub, Linear, Jira, or Notion issue APIs itself. The agent inside T3
Code reads GitHub issues with `gh` and reads Linear, Jira, and Notion links through MCP servers
configured in T3 Code. GitHub issues, local markdown files, and inline prompts (`-p`) don't need
any MCP setup.

## Install

Requires macOS or Linux, Node 24 or later, `git`, the GitHub CLI (`gh`) signed in with
`gh auth login`, and T3 Code (`t3`).

```sh
curl -fsSL https://raw.githubusercontent.com/ZachMcM/openmill/main/install.sh | sh
```

To track prereleases (`-rc.<n>`), pass `--prerelease`:

```sh
curl -fsSL https://raw.githubusercontent.com/ZachMcM/openmill/main/install.sh | sh -s -- --prerelease
```

The first install runs `openmill install`, a setup wizard that configures job concurrency, lets you
use the built-in workflow prompts or customize them, and compiles the native macOS notification
helper (`Openmill.app`). Provider, model, and effort defaults come from your T3 Code project
settings and can be overridden per job on `openmill add`. Later installs and updates skip the
wizard. Run `openmill install --reconfigure` to change those answers, `openmill update` to upgrade,
and `openmill uninstall` to remove openmill.

See [Installation](docs/installation.md) for details.

## Quick start

Run `openmill add` inside a git repo that's already added as a project in a running T3 Code
instance. Inline prompts don't need any MCP servers.

```sh
openmill doctor                      # check node, git, gh, t3, and config
openmill add -p "Add a health check endpoint"
openmill watch                       # follow the job until its draft PR opens
```

## Queueing work

Queue work from any supported target:

```sh
openmill add https://github.com/acme/app/issues/123
openmill add https://linear.app/acme/issue/ENG-142/oauth-login
openmill add https://acme.atlassian.net/browse/PLAT-889 --deps eng-142
openmill add docs/auth.md
openmill add -p "Add rate limiting to POST /login"
openmill add --batch stack.json
```

Every target type derives a job ID automatically (pass `--id <name>` to override it). Pass
`--interactive` when you want to drive the T3 Code thread yourself, then let openmill take over PR
watching and downstream jobs once you open a draft PR. Already have an open PR or branch? Run
`openmill adopt <pr-or-branch>` to bring it into the dependency tree, PR watcher, follow-ups, and
restacking loop.

Watch jobs from the terminal:

```sh
openmill ls
openmill watch
openmill open eng-142
openmill prune --dry-run
```

Each job runs in its own git worktree and T3 Code thread. The agent implements the task, runs the
repository's checks, and opens a draft PR without marking it ready or merging it.

Once the draft PR is up, openmill polls GitHub with conditional ETag requests and batched
GraphQL queries. If CI fails or a trusted reviewer leaves unresolved threads, openmill queues a
follow-up turn. When a parent PR merges, openmill rebases and retargets its stacked children.

Run `openmill prune` to clean up finished jobs. It also removes the worktrees and branches of
closed and cancelled jobs as long as nothing would be lost.

## Troubleshooting

- Run `openmill doctor` to check prerequisites and setup. See
  [CLI reference](docs/cli.md#openmill-doctor).
- Read the server log at `~/.openmill/server.log`.
- For more detail, stop the server and start it again with debug logging:

  ```sh
  openmill server stop
  OPENMILL_DEBUG=1 openmill ls
  ```

- Common first-run problems:
  - `gh auth status` fails: run `gh auth login`.
  - The repo has no `origin` remote: openmill pushes branches to `origin`, so add one with
    `git remote add origin <url>`.
  - `t3` is missing from `PATH`: install T3 Code and check that `t3 --version` works.
  - A Linear, Jira, or Notion job stalls in `needs_input`: configure that MCP server in T3 Code.

## Documentation

- [Installation](docs/installation.md): prerequisites, `install.sh`, the setup wizard, native
  notifications, updating, and uninstalling
- [Usage](docs/usage.md): queueing targets, stacked `--deps`, interactive mode, watching jobs, and
  customizing prompts
- [CLI reference](docs/cli.md): every command, flag, and environment variable
- [How it works](docs/how-it-works.md): T3 Code polling, ETag and GraphQL PR watching, restacking,
  and job states
- [Configuration](docs/configuration.md): `~/.openmill/config.json`, JSON Schema autocomplete,
  per-repo overrides, and prompt templates
- [Contributing](CONTRIBUTING.md): local development setup
- [Security](SECURITY.md): reporting vulnerabilities and the trust model

## License

[MIT](LICENSE)
