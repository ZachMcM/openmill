<p><img src="assets/logo.svg" alt="openmill" width="96" height="96" /></p>

# openmill

A local software factory built on T3 Code.

> [!WARNING]
> openmill is in early development. Commands, config keys, and job states can change between minor
> versions.

Queue a Linear ticket, Jira ticket, Notion page, local markdown file, or inline prompt. Chain
related tasks with `--deps`. openmill creates stacked git worktrees, starts T3 Code threads,
watches GitHub PRs, runs CI and review follow-ups, and sends native desktop notifications when a
PR needs your eyes.

Everything runs on your machine. There is no hosted service, no repo-level config file, and no
`.gitignore` churn.

## Install

Requires macOS or Linux, Node 24 or later, `git`, the GitHub CLI (`gh`) signed in with
`gh auth login`, and T3 Code (`t3`).

```sh
curl -fsSL https://github.com/ZachMcM/openmill/releases/latest/download/install.sh | sh
```

To track prereleases (`-rc.<n>`), pass `--prerelease`:

```sh
curl -fsSL https://github.com/ZachMcM/openmill/releases/latest/download/install.sh | sh -s -- --prerelease
```

The first install runs `openmill install`, a setup wizard that picks your default T3 Code provider,
model, effort, and concurrency, installs the `verify` skill, and compiles the native macOS
notification helper (`Openmill.app`). Later installs and updates skip the wizard. Run
`openmill install --reconfigure` to change those answers, `openmill update` to upgrade, and
`openmill uninstall` to remove openmill.

See [Installation](docs/installation.md) for details.

## Quick start

Queue work from any supported target:

```sh
openmill add https://linear.app/acme/issue/ENG-142/oauth-login
openmill add https://acme.atlassian.net/browse/PLAT-889 --deps eng-142
openmill add docs/auth.md
openmill add -p "Add rate limiting to POST /login" --id rate-limit
```

Linear URLs, Jira URLs, and local markdown files derive their job ID automatically. Notion URLs
and inline prompts take `--id`. Pass `--interactive --id <name>` when you want to drive the T3
Code thread yourself, then let openmill take over PR watching and downstream jobs once you open a
draft PR.

Watch jobs from the terminal:

```sh
openmill ls
openmill watch
openmill open eng-142
```

Each job runs in its own git worktree and T3 Code thread. Before committing, the agent runs the
`verify` skill, which spawns two parallel read-only subagents to check correctness and simplicity.
The agent opens a draft PR and never marks it ready or merges it.

Once the draft PR is open, openmill polls GitHub with conditional ETag requests and batched
GraphQL queries. When CI fails or a trusted reviewer leaves unresolved threads, openmill queues a
follow-up turn. When a parent PR merges, openmill rebases and retargets its stacked children.

## Documentation

- [Installation](docs/installation.md): prerequisites, `install.sh`, the setup wizard, native
  notifications, updating, and uninstalling
- [Usage](docs/usage.md): queueing targets, stacked `--deps`, interactive mode, watching jobs, and
  customizing prompts
- [CLI reference](docs/cli.md): every command, flag, and environment variable
- [How it works](docs/how-it-works.md): T3 Code polling, the `verify` skill, ETag and GraphQL PR
  watching, restacking, and job states
- [Configuration](docs/configuration.md): `~/.openmill/config.json`, JSON Schema autocomplete,
  per-repo overrides, and prompt templates
- [Contributing](CONTRIBUTING.md): local development setup

## License

[MIT](LICENSE)
