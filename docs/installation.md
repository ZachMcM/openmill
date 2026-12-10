# Installation

This page covers prerequisites, installing openmill from GitHub Releases, the first-run setup
wizard, native desktop notifications, updating, and uninstalling.

## Prerequisites

- macOS or Linux
- Node 24 or later
- `git`
- GitHub CLI (`gh`), signed in with `gh auth login`
- T3 Code (`t3`)
- On macOS, Xcode Command Line Tools (`xcode-select --install`) for native desktop notifications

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

1. Default T3 Code provider, model, and effort level.
2. Maximum concurrent jobs (`concurrency`).
3. Installation of the `openmill-verify` skill via symlink or copy into your Claude, Codex, and Antigravity
   skill directories.
4. On macOS, compilation and local ad-hoc signing of `~/.openmill/Openmill.app` for native desktop
   notifications.

The wizard writes `setupComplete: true` to `~/.openmill/config.json` alongside
`~/.openmill/config.schema.json`. Later installs and updates see `setupComplete: true` and skip
the prompts.

To rerun the wizard at any time:

```sh
openmill install --reconfigure
```

Pass `--yes` to accept defaults without interactive prompts. Without the wizard, openmill installs
the skill only for agents whose folder (`~/.claude`, `~/.codex`, or `~/.gemini`) already exists.

openmill marks every skill copy it writes with a `.openmill-managed` file. Install, update, and
uninstall never replace or delete an `openmill-verify` folder without that marker or a link that
points somewhere other than `~/.agents/skills/openmill-verify`; they skip it with a warning instead.

## Native desktop notifications

openmill sends native desktop notifications only. It does not integrate with Slack, Discord, or
custom shell commands.

- **macOS.** During install and update, openmill compiles a headless Swift app bundle at
  `~/.openmill/Openmill.app` with `swiftc` and ad-hoc signs it with `codesign`. The app has no
  Dock icon (`LSUIElement`), posts notifications through `UNUserNotificationCenter`, and opens the
  PR or T3 Code thread when you click a banner. If `swiftc` is missing, install skips building
  `Openmill.app` and prints an `xcode-select --install` reminder. There is no `osascript` fallback.
- **Linux.** The server calls `notify-send -a openmill -i <icon>`. If `notify-send` is not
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
It keeps your `config.json`, skips the setup wizard when `setupComplete` is `true`, refreshes the
`openmill-verify` skill and `Openmill.app` when their sources change, and stops a running server from an
older version so the next command starts the new one.

With `--prerelease`, openmill picks the highest semver tag across both stable releases and
`-rc.<n>` prereleases.

Run `openmill doctor` after installing or updating to check your setup. See
[CLI reference](./cli.md#openmill-doctor).

### Upgrading from earlier versions

v0.1.0 is a rewrite built on T3 Code, and it restarts the version numbers. Earlier releases (v0.2
through v0.8) installed from npm, and their `openmill update` can't upgrade to v0.1.0. Stop the old
server, back up your job history, remove the npm package, and install with `install.sh`:

```sh
openmill server stop
cp ~/.openmill/openmill.db ~/.openmill/openmill.db.bak
npm uninstall -g openmill
curl -fsSL https://raw.githubusercontent.com/ZachMcM/openmill/main/install.sh | sh
```

The new server migrates the database on its first start. It moves any job left in `running`
without a T3 Code thread ID, such as a job started by an older build, to `failed`. Run
`openmill requeue <id>` to start one again in a new T3 Code thread.

## Uninstalling

```sh
openmill uninstall
openmill uninstall --purge
openmill uninstall --purge --yes
```

`openmill uninstall` stops the background server and removes installed versions, CLI symlinks,
`~/.openmill/Openmill.app`, and the installed `openmill-verify` skill links or copies. It keeps your config
and database under `~/.openmill` unless you pass `--purge`. `--purge` asks before deleting
`~/.openmill`; add `--yes` to skip the prompt (required when stdin is not a terminal).

Next: [Usage](./usage.md), [CLI reference](./cli.md), [How it works](./how-it-works.md), or
[Configuration](./configuration.md).
