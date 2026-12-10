<p><img src="assets/logo.svg" alt="openmill" width="96" height="96" /></p>

# openmill

A local software factory built on T3 Code.

Queue a Linear ticket, Jira ticket, Notion page, local markdown file, or inline prompt. Chain
related tasks with `--deps`. openmill creates stacked git worktrees, starts T3 Code threads,
watches GitHub PRs, runs CI and review follow-ups, and sends native desktop notifications when a
PR needs your eyes.

Everything runs on your machine. There is no hosted service, no repo-level config file, and no
`.gitignore` churn.

> **Early release (v0.1).** openmill is new. Expect rough edges, breaking changes between minor
> versions, and the occasional job that needs a nudge. It only ever opens draft PRs and never
> merges, so you stay the last step before anything lands. Please
> [file an issue](https://github.com/ZachMcM/openmill/issues/new/choose) when something breaks.

## What is T3 Code?

[T3 Code](https://t3.codes) is a desktop app and CLI (`t3`) for running coding agents such as
Claude Code and Codex in threads. openmill doesn't run agents itself. It starts T3 Code threads,
polls them, and handles the git, GitHub, and notification work around them.

openmill never calls the Linear, Jira, or Notion APIs. The agent inside T3 Code reads tickets
through MCP servers, so Linear, Jira, and Notion URLs only work once you configure the matching MCP
server in T3 Code. Local markdown files and inline prompts (`-p`) need no MCP setup.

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

The first install runs `openmill install`, a setup wizard that picks your default T3 Code provider,
model, effort, and concurrency, installs the `openmill-verify` skill, and compiles the native macOS
notification helper (`Openmill.app`). Later installs and updates skip the wizard. Run
`openmill install --reconfigure` to change those answers, `openmill update` to upgrade, and
`openmill uninstall` to remove openmill.

See [Installation](docs/installation.md) for details.

## Quick start

This path needs no MCP servers. It uses a throwaway GitHub repo so you can watch a full run without
touching real code.

```sh
openmill doctor                      # check node, git, gh, t3, and config
gh repo create openmill-sandbox --private --clone --add-readme
cd openmill-sandbox
openmill add -p "Add a hello.py that prints 'hello from openmill' and a test for it"
openmill watch                       # follow the job until its draft PR opens
```

openmill creates a worktree, starts a T3 Code thread, and the agent opens a draft PR on
`openmill-sandbox`. Delete the repo with `gh repo delete openmill-sandbox` when you're done.

## Queueing work

Queue work from any supported target:

```sh
openmill add https://linear.app/acme/issue/ENG-142/oauth-login
openmill add https://acme.atlassian.net/browse/PLAT-889 --deps eng-142
openmill add docs/auth.md
openmill add -p "Add rate limiting to POST /login"
```

Every target type derives a job ID automatically (pass `--id <name>` to override it). Pass
`--interactive` when you want to drive the T3 Code thread yourself, then let openmill take over PR
watching and downstream jobs once you open a draft PR.

Watch jobs from the terminal:

```sh
openmill ls
openmill watch
openmill open eng-142
```

Each job runs in its own git worktree and T3 Code thread. Before committing, the agent runs the
`openmill-verify` skill, which spawns two parallel read-only subagents to check correctness and simplicity.
The agent opens a draft PR and never marks it ready or merges it.

Once the draft PR is open, openmill polls GitHub with conditional ETag requests and batched
GraphQL queries. When CI fails or a trusted reviewer leaves unresolved threads, openmill queues a
follow-up turn. When a parent PR merges, openmill rebases and retargets its stacked children.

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
- [How it works](docs/how-it-works.md): T3 Code polling, the `openmill-verify` skill, ETag and GraphQL PR
  watching, restacking, and job states
- [Configuration](docs/configuration.md): `~/.openmill/config.json`, JSON Schema autocomplete,
  per-repo overrides, and prompt templates
- [Contributing](CONTRIBUTING.md): local development setup
- [Security](SECURITY.md): reporting vulnerabilities and the trust model
- [Changelog](CHANGELOG.md)

## License

[MIT](LICENSE)
