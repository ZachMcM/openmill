<p><img src="assets/logo.svg" alt="openmill" width="96" height="96" /></p>

# openmill

A local job runner for coding agents. Jobs run in T3 Code or Rex.

Queue a GitHub issue, Linear ticket, Jira ticket, Notion page, local markdown file, or inline
prompt. Chain related tasks with `--deps`. openmill spins up stacked git worktrees, starts an agent
for each job, watches GitHub PRs, runs CI and review follow-ups, and sends native desktop
notifications when a PR needs your attention.

Everything runs on your machine. There's no hosted service, no repo-level config file, and no
`.gitignore` churn.

## Runners

openmill doesn't include an agent. It hands each job to a runner and handles the git, GitHub, and
notification work around it. You pick a default runner for new jobs:

- **T3 Code.** [T3 Code](https://t3.codes) is a desktop app and CLI (`t3`) for running coding agents
  in threads. Each job is a thread. You don't have to configure an agent, because T3 Code's
  project settings already pick one.
- **Rex.** Rex is a terminal multiplexer. Each job is a tab running Claude Code, Codex, Pi,
  Grok Build, or Antigravity.

The runner is the only setting T3 Code needs, and Rex also needs an agent. Either of these is a
complete `~/.openmill/config.json`:

```json
{ "runner": "t3" }
```

```json
{ "runner": "rex", "agent": "codex" }
```

You can also set a default `agent`, `model`, and `effort`, globally, per repo, or per job. See
[Runner, agent, model, and effort](docs/configuration.md#runner-agent-model-and-effort).

Switch at any time with `openmill runner t3` or `openmill runner rex`, or use another runner for one
repo or one job. Jobs you already added stay on the runner they were added with. See
[Choosing a runner](docs/usage.md#choosing-a-runner).

openmill never calls the GitHub, Linear, Jira, or Notion issue APIs itself. The agent reads GitHub
issues with `gh` and reads Linear, Jira, and Notion links through MCP servers. Configure those in T3
Code, or in the agent itself if you use Rex. GitHub issues, local markdown files, and
inline prompts (`-p`) don't need any MCP setup.

## Install

Requires macOS or Linux, Node 24 or later, `git`, the GitHub CLI (`gh`) signed in with
`gh auth login`, and one runner:

- T3 Code, with `t3` on your `PATH`
- Rex, with a [supported agent](docs/installation.md#prerequisites). So far openmill's Rex runner has
  only been tested on macOS.

You can install openmill first and the runner later.

```sh
curl -fsSL https://raw.githubusercontent.com/ZachMcM/openmill/main/install.sh | sh
```

To track prereleases (`-rc.<n>`), pass `--prerelease`:

```sh
curl -fsSL https://raw.githubusercontent.com/ZachMcM/openmill/main/install.sh | sh -s -- --prerelease
```

The first install runs `openmill install`, a setup wizard that asks which runner to use, configures
job concurrency, lets you use the built-in workflow prompts or customize them, and compiles the
native macOS notification helper (`Openmill.app`). You can override the runner, agent, model, and
effort per job on `openmill add`. Later installs and updates skip the wizard. Run
`openmill install --reconfigure` to change those answers, `openmill update` to upgrade, and
`openmill uninstall` to remove openmill.

See [Installation](docs/installation.md) for details.

## Quick start

Run `openmill add` inside a git repo. On T3 Code, the repo must already be a project in a running T3
Code instance. Inline prompts don't need any MCP servers.

```sh
openmill doctor                      # check node, git, gh, the runner, and config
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
`--interactive` when you want to drive the agent yourself, then let openmill take over PR watching
and downstream jobs once you open a draft PR. Already have an open PR or branch? Run `openmill adopt
<pr-or-branch>` to bring it into the dependency tree, PR watcher, follow-ups, and restacking loop.

Watch jobs from the terminal:

```sh
openmill ls
openmill watch
openmill open eng-142
openmill prune --dry-run
```

Each job runs in its own git worktree, in a T3 Code thread or a Rex tab. The agent implements the
task, runs the repository's checks, and opens a draft PR without marking it ready or merging it.

Once the draft PR is up, openmill polls GitHub with conditional ETag requests and batched
GraphQL queries. If CI fails, or a trusted reviewer leaves unresolved threads or requests changes,
openmill queues a follow-up turn. When a parent PR merges, openmill rebases and retargets its
stacked children.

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
  - A job fails because its runner isn't installed: install it, then run `openmill requeue <id>`. If
    the job fails the same way again, run `openmill server stop` first so the server picks up your
    new `PATH`.
  - A Linear, Jira, or Notion job stalls in `needs_input`: configure that MCP server in T3 Code, or
    in the agent itself if you use Rex.

## Documentation

- [Installation](docs/installation.md): prerequisites for each runner, `install.sh`, the setup
  wizard, native notifications, updating, and uninstalling
- [Usage](docs/usage.md): choosing a runner, queueing targets, stacked `--deps`, interactive mode,
  watching jobs, and customizing prompts
- [CLI reference](docs/cli.md): every command, flag, and environment variable
- [How it works](docs/how-it-works.md): how each runner is tracked, ETag and GraphQL PR watching,
  restacking, job states, and known limits
- [Configuration](docs/configuration.md): `~/.openmill/config.json`, JSON Schema autocomplete,
  per-repo overrides, and prompt templates
- [Contributing](CONTRIBUTING.md): local development setup
- [Security](SECURITY.md): reporting vulnerabilities and the trust model

## License

[MIT](LICENSE)
