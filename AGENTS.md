# AGENTS.md

openmill is a local software factory built on T3 Code. `openmill add` queues Linear, Jira, or
Notion URLs, local markdown files, or inline prompts, and a background server runs each one through
a T3 Code thread until it ends as a draft PR.

## Commands

Use pnpm for everything. Never use npm or yarn, and never edit `pnpm-lock.yaml` by hand.

- `pnpm install` installs the workspace.
- `pnpm check` runs format check, lint, typecheck, and tests. It must pass before every commit, and it is what CI runs on Ubuntu along with `pnpm build`.
- `pnpm format` and `pnpm lint:fix` fix what they can.
- `pnpm build`, `pnpm typecheck`, and `pnpm test` run through Turbo across all packages. To target one package, use `pnpm --filter <name> <script>`, for example `pnpm --filter @openmill/core test`.
- Add dependencies with `pnpm --filter <name> add <dep>`. Put shared tool versions in the `catalog` in `pnpm-workspace.yaml` and reference them as `catalog:`. Workspace packages depend on each other with `workspace:*`.
- `@openmill/db` uses Node's built-in `node:sqlite` (`DatabaseSync`) with `PRAGMA user_version` migrations in `packages/db/src/`. There is no Drizzle or migration generator.
- Run the CLI from source with `node apps/cli/src/index.ts <command>`. Set `OPENMILL_HOME` to a temp directory so you don't touch `~/.openmill`.
- Turbo caches task results. If a result looks stale, rerun with `--force`, and don't delete `.turbo` directories to work around it.

## Boundaries

| Package                                | Owns                                                                                                                         | May depend on            |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- | ------------------------ |
| `@openmill/core` (`packages/core`)     | Target parsing, dependency graph, state transitions, scheduling decisions, config rules, JSON Schema, prompt composition     | nothing in the workspace |
| `@openmill/db` (`packages/db`)         | `node:sqlite` (`DatabaseSync`) schema, `PRAGMA user_version` migrations, queries                                             | nothing in the workspace |
| `@openmill/assets` (`packages/assets`) | The `verify` skill (`skills/verify/SKILL.md`) and bundled notification icon                                                  | nothing in the workspace |
| `@openmill/server` (`apps/server`)     | Hono routes and SSE, scheduler, T3 Code runner (`apps/server/src/runner/`), git and `gh` calls, PR watcher, desktop notifier | core, db, assets         |
| `openmill` (`apps/cli`)                | Commander commands, typed client, SSE watch view, server auto-start, `install`, `update`, and `uninstall`                    | core, server, assets     |

- `core` does no I/O: no filesystem, network, processes, or clock. Keep it pure so it stays easy to unit test.
- The server is the only process that opens SQLite. The CLI never imports `@openmill/db` and talks to the server only through the typed client from `@openmill/server/client`.
- Request and response shapes come from the server's Hono routes. Don't redeclare them in the CLI.
- Only the server runs `git`, `gh`, `t3`, and native desktop notifications (`~/.openmill/Openmill.app` on macOS, `notify-send` on Linux). The exceptions are in the CLI. `openmill install`, `update`, and `uninstall` run before a server exists. They may check that `git`, `gh`, and `t3` are installed, fetch and verify GitHub Releases through `install.sh`, symlink or copy the `verify` skill into Claude, Codex, and Antigravity skill directories, and compile and ad-hoc sign `~/.openmill/Openmill.app` with `swiftc`, `codesign`, `sips`, and `iconutil` on macOS.
- All T3 Code invocation and thread polling logic lives in `apps/server/src/runner/`. Do not add terminal multiplexers (`rex`, `herdr`, `tmux`), direct agent CLI adapters (`claude`, `codex`), hooks (`openmill hook`), agent plugins, or webhook notifiers (Slack, Discord, `notify_command`).
- Keep the `verify` skill usable by hand. Pass run-specific context in the non-configurable prompt preamble instead of editing the skill for openmill.

## Design and infra

- Design docs in `.design-docs/` are the spec for a change. They are gitignored. Don't edit or commit them.
- When a design doc and this file disagree, follow this file and note the conflict in the PR.
- User-facing behavior is documented in `docs/`. Update the matching page in the same PR.
- State lives under `~/.openmill/`, or `OPENMILL_HOME` when it's set. Resolve paths through `resolvePaths()` and don't hardcode them.
- The server listens on a unix socket with mode `0600` and serves both JSON routes and SSE (`GET /events`). It never listens on a TCP port.
- The scheduler is event-driven. Do not add ad-hoc timers to it. The server has two polling loops: the T3 Code thread poller (every 2 to 3 seconds via `t3 thread list`) and the PR watcher (REST ETag fast-lane, batched GraphQL, and 2-minute safety net). Both emit events that trigger scheduling passes.
- Never weaken the draft-only, no-merge rules in the default prompts or the `verify` skill.
- Runs need macOS or Linux, Node 24 or later, and T3 Code (`t3`).
- Target Node 24 or later and ES modules. Workspace packages export TypeScript source directly. Only the CLI is bundled, with tsdown.
- Distribution uses GitHub Releases, `install.sh`, and a standalone tsdown bundle (`apps/cli/dist/bin/openmill.mjs`) that bundles all runtime JS dependencies so no `node_modules` directory is needed after unpack. Files found through `import.meta.url` must be copied into `dist/` in `apps/cli/tsdown.config.ts`.

## Comments

- Avoid comments and doc strings. If code seems to need one, first rewrite the code so it doesn't.
- Don't use comments to send messages to users or reviewers.
- Write a comment only when it gives context that someone can't reliably find by reading the codebase, such as an outside constraint or a non-obvious reason.

## Code and tests

- Use strict TypeScript. Prefer `unknown` plus narrowing over `any`.
- Add tests sparingly and thoughtfully where business logic needs protection against realistic failures or regressions. Avoid test bloat, tests that merely mirror the implementation, and unreachable edge cases. Do not add production code or abstractions solely to support those cases.
- Co-locate unit tests as `*.test.ts` beside pure functions, parsers, envelopes, payload validation, and other atomic logic without integrations.
- Use Vitest by default. Use Jest only for a Node-specific reason.
- CI runs on Ubuntu only. Use `node:path` (`join`, `resolve`) to build paths and `os.tmpdir()` instead of hardcoded `/tmp`.
- Avoid adding function parameters or overrides solely for tests. Use module mocks, global stubs, or fake timers instead.
- Do not add integration or end-to-end tests yet.
