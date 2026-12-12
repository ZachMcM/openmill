# Changelog

## v0.2.0

### Changed

- Jobs now use T3 Code's project defaults for provider, model, and effort instead of separate
  defaults in `config.json`.
- Removed `provider`, `model`, and `effort` from `config.json`, `openmill install`, `openmill config`,
  and `openmill doctor`. Existing config files containing those keys still load and ignore them.
- Per-job `--provider`, `--model`, and `--effort` overrides remain on `openmill add` (flags and
  interactive mode). `--provider` now requires `--model`, `--effort` requires both `--provider` and
  `--model`, and `--force` requeues clear previous overrides unless passed again.
- Migrated SQLite so `runs.effort` is nullable for runs using T3 Code's defaults.

## v0.1.0

Initial public release built on T3 Code.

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
- `openmill ls`, `watch`, `show`, `open`, `cancel`, `requeue`, and `prune` for managing jobs.
- `openmill config` and `openmill prompt` for global and per-repo settings, with a JSON Schema for
  editor autocomplete.
- `openmill install`, `update`, `uninstall`, and `doctor`, plus an `install.sh` that verifies
  release checksums.
