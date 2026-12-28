# Installation

How to install openmill from GitHub Releases, set up notifications, update, and uninstall.

## Prerequisites

- macOS or Linux
- Node 24 or later
- `git`
- GitHub CLI (`gh`), signed in with `gh auth login`
- A runner, T3 Code or Rex
- On macOS, Xcode Command Line Tools (`xcode-select --install`) for native desktop notifications

Each runner needs different things:

| Runner  | Needs                                                                                             |
| ------- | ------------------------------------------------------------------------------------------------- |
| T3 Code | `t3` on your `PATH`, T3 Code running, and each repo added as a T3 Code project                    |
| Rex     | `Rex.app` in `/Applications` or `rex` on your `PATH`, plus one of the agents below on your `PATH` |

Rex jobs need one of these agents. The name is what you pass to `--agent`, and the
command openmill runs:

| Agent       | Name     | Minimum version |
| ----------- | -------- | --------------- |
| Claude Code | `claude` | 2.1.295         |
| Codex       | `codex`  | 0.163.0         |
| Pi          | `pi`     | 1.6.1           |
| Grok Build  | `grok`   | 1.0.52          |
| Antigravity | `agy`    | 1.5.32          |

Older versions don't report their status to the terminal reliably, which is how openmill follows a
Rex job. The macOS app includes its own `rex` binary, so you don't need to put `rex` on your `PATH`.

## Install

Install the latest stable release:

```sh
curl -fsSL https://raw.githubusercontent.com/ZachMcM/openmill/main/install.sh | sh
```

Install the latest prerelease (`-rc.<n>` or newer stable):

```sh
curl -fsSL https://raw.githubusercontent.com/ZachMcM/openmill/main/install.sh | sh -s -- --prerelease
```

Install a specific version:

```sh
curl -fsSL https://raw.githubusercontent.com/ZachMcM/openmill/main/install.sh | sh -s -- --version v0.1.0
```

`install.sh` checks for Node 24 or later, downloads `openmill-<version>.tar.gz` and `SHA256SUMS`
from GitHub Releases, verifies the SHA-256 digest, unpacks the standalone bundle into
`~/.openmill/versions/<version>`, and points `~/.openmill/current` at it. It links
`~/.openmill/bin/openmill` and, when `~/.local/bin` exists or is on `PATH`, links
`~/.local/bin/openmill`. If `GITHUB_TOKEN` is set or `gh auth token` returns a token, `install.sh`
uses it to avoid anonymous GitHub API rate limits.

At the end, `install.sh` runs `openmill install`.

## First-run wizard

On first install, `openmill install` runs an interactive wizard that configures:

1. The runner for new jobs. It asks for an agent only if you pick Rex and don't have one configured
   for it.
2. Maximum concurrent jobs (`concurrency`).
3. Workflow prompts: keep the built-in `feature` and `followup` prompts or customize them in your
   editor.
4. The [agent skill](./usage.md#agent-skill): which skill directories to install it in, if any.
5. On macOS, compilation and local ad-hoc signing of `~/.openmill/Openmill.app` for native desktop
   notifications.

The wizard writes `setupComplete: true` to `~/.openmill/config.json` alongside
`~/.openmill/config.schema.json`. Later installs and updates see `setupComplete: true` and skip
the prompts.

To rerun the wizard at any time:

```sh
openmill install --reconfigure
```

To change the Rex agent later, run `openmill config set agent <name>`.

Pass `--yes` to skip the questions. It keeps the runner you already configured, or T3 Code on a new
setup.

## If the runner isn't installed yet

You can finish setup without the runner. When the wizard or `openmill runner <t3|rex>` can't find
the runner you picked, it says why and lets you choose another runner or continue with this one. If
you continue, it saves your choice and reminds you what to install. Cancelling saves nothing. A Rex
agent that is missing or too old gets the same question.

Without questions to answer, the commands behave differently:

- `openmill install` warns and finishes when you pass `--yes`, when there's no terminal, or when
  setup is already complete. `openmill update` runs it too, so a missing runner doesn't fail an
  update.
- `openmill runner <t3|rex>` without a terminal exits with an error and saves nothing.

`git`, `gh`, and Node 24 are always required.

`openmill add` still accepts jobs while the runner is missing, but each job moves to `failed` when
it starts, with a reason that says what to install. After you install it, run `openmill requeue
<id>`. You don't need to run `openmill runner` again. If the job fails the same way, the background
server is still using your old `PATH`. Run `openmill server stop`, then requeue the job.

Rex starts agents through a login shell, so the agent must also be on the `PATH` your login shell
sets up. If a job says Rex couldn't find the agent, check that first.

`openmill doctor` reports a missing runner or agent as a failure until you install it.

## Native desktop notifications

openmill only sends native desktop notifications. It doesn't integrate with Slack, Discord, or
custom shell commands.

- **macOS.** During install and update, openmill compiles a headless Swift app bundle at
  `~/.openmill/Openmill.app` with `swiftc` and ad-hoc signs it with `codesign`. The app has no Dock
  icon (`LSUIElement`), sends notifications through `UNUserNotificationCenter`, and opens the PR or
  T3 Code thread when you click a banner. If `swiftc` is missing, install skips building
  `Openmill.app` and prints an `xcode-select --install` reminder. There's no `osascript` fallback.
- **Linux.** The server runs `notify-send -a openmill -i <icon>`. If `notify-send` isn't
  installed, the server disables desktop notifications for that run and logs once.

Turn notifications off at any time with `openmill config set notify_desktop false`. See
[Configuration](./configuration.md) for all config keys.

## Updating

```sh
openmill update
openmill update --prerelease
openmill update --version v0.1.0-rc.1
openmill update --force
```

`openmill update` fetches `install.sh` from GitHub Releases and runs it with the flags you passed.
It keeps your `config.json`, skips the setup wizard when `setupComplete` is `true`, refreshes
installed copies of the agent skill and `Openmill.app` when their sources change, and stops a
running server from an older version so the next command starts the new one.

With `--prerelease`, openmill picks the highest semver tag across both stable releases and
`-rc.<n>` prereleases.

Run `openmill doctor` after installing or updating to check your setup. See
[CLI reference](./cli.md#openmill-doctor).

## Uninstalling

```sh
openmill uninstall
openmill uninstall --purge
openmill uninstall --purge --yes
```

`openmill uninstall` stops the background server and removes installed versions, CLI symlinks,
installed agent skills, and `~/.openmill/Openmill.app`. It leaves your config and database under
`~/.openmill` alone unless you pass `--purge`. `--purge` asks before deleting `~/.openmill`. Add
`--yes` to skip the prompt (required when stdin isn't a terminal).

Next: [Usage](./usage.md), [CLI reference](./cli.md), [How it works](./how-it-works.md), or
[Configuration](./configuration.md).
