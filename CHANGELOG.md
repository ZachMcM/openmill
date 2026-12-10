# Changelog

## v0.1.0

A rewrite built on T3 Code that restarts the version numbers. Earlier releases shipped on npm. See
[Upgrading from earlier versions](docs/installation.md#upgrading-from-earlier-versions).

### Added

- `openmill add` queues Linear, Jira, and Notion URLs, local markdown files, inline prompts
  (`-p`), and interactive sessions (`--interactive`). Job IDs derive from the target, and `--deps`
  stacks jobs into dependent draft PRs.
- A background server on a `0600` Unix socket drives each job through its own git worktree and T3
  Code thread, and survives restarts by polling `t3 thread list`.
- The bundled `openmill-verify` skill runs two read-only subagents, one for correctness and one for
  simplicity, before every commit.
- A GitHub PR watcher with REST ETag polling, batched GraphQL, and a 2-minute safety net queues
  follow-ups for failing CI and unresolved threads from trusted reviewers.
- `review_push` and `ci_push` gates. Gated follow-ups wait in `awaiting_push` until you approve with
  `openmill requeue <id>` or push the branch.
- Restacking. When a parent PR merges, openmill rebases, force-pushes with lease, and retargets each
  child PR. Merge cleanup keeps worktrees that hold uncommitted or unpushed work.
- Native desktop notifications through `Openmill.app` on macOS and `notify-send` on Linux.
- `openmill ls`, `watch`, `show`, `open`, `cancel`, and `requeue` for managing jobs.
- `openmill config` and `openmill prompt` for global and per-repo settings, with a JSON Schema for
  editor autocomplete.
- `openmill install`, `update`, `uninstall`, and `doctor`, plus an `install.sh` that verifies
  release checksums.
