# AGENTS.md

openmill is a local job runner for coding agents, built on T3 Code. The CLI queues Linear, Jira, or Notion URLs,
local markdown files, or inline prompts, and a background server drives each job through a T3 Code
thread to a draft PR.

## Layout

| Path              | Package            | Role                                                                                       |
| ----------------- | ------------------ | ------------------------------------------------------------------------------------------ |
| `packages/core`   | `@openmill/core`   | Pure logic: target parsing, DAG, state machine, scheduling, config, prompts, API, paths    |
| `packages/db`     | `@openmill/db`     | `node:sqlite` (`DatabaseSync`) schema, `PRAGMA user_version` migrations, queries           |
| `packages/assets` | `@openmill/assets` | Bundled `openmill-verify` skill (`skills/openmill-verify/SKILL.md`) and notification icon  |
| `apps/server`     | `@openmill/server` | Hono + SSE unix socket daemon, scheduler, T3 Code runner, `git`/`gh`, PR watcher, notifier |
| `apps/cli`        | `openmill`         | Commander CLI, typed server client, SSE watch view, `install`, `update`, `uninstall`       |

`apps/server/src` is split by domain: `http/` (Hono app, routes, SSE, typed client), `mill/`
(scheduler and job lifecycle), `github/` (PR watcher and GitHub API), `runner/` (T3 Code threads),
`notifier/` (desktop notifications), and `sys/` (process exec, `git`, events, config store), with
`daemon.ts` wiring them together. Package exports:

- `@openmill/server`: `startServer` and `runServerForeground`.
- `@openmill/server/client`: the typed domain client (`client.<resource>.<action>`) and
  `ApiClientError`.
- `@openmill/server/config`: config persistence.

`apps/cli/src/index.ts` only registers commands. Each command lives in `src/commands/`, and shared
helpers live in `src/lib/`.

## Commands

Use `pnpm` across the workspace.

- `pnpm install` installs dependencies.
- `pnpm check` runs format check (`oxfmt`), lint (`oxlint`), typecheck, and Vitest tests.
- `pnpm build` builds the workspace and bundles the standalone CLI via `tsdown`.
- `pnpm format` and `pnpm lint:fix` auto-fix formatting and lint issues.
- `pnpm --filter <name> <script>` targets a single package.
- `OPENMILL_HOME=$(mktemp -d) node apps/cli/src/index.ts <cmd>` runs the CLI from source without
  touching `~/.openmill`.

## Architecture notes

- **Dependency direction.** `core`, `db`, and `assets` have no workspace dependencies. `core` stays
  pure with no disk or network I/O. Only `server` opens SQLite; `cli` talks to `server` through the
  typed domain client (`@openmill/server/client`). Shared request/response Zod schemas, response
  and SSE payload types (`api.ts`), and path resolution (`paths.ts`) live in `core`.
- **File size.** `oxlint` enforces a 500-line ceiling (`max-lines`) on source files; tests are
  exempt. Split a file by responsibility before it reaches the limit.
- **Runtime and transport.** Node 24+ ESM. State lives under `~/.openmill` (overridden by
  `OPENMILL_HOME`, resolved via `resolvePaths()`). The daemon listens on a `0600` unix socket
  serving JSON routes and `GET /events` SSE, never TCP.
- **Execution model.** The scheduler is event-driven, fed by two loops in `apps/server`: the T3
  Code thread poller (`t3 thread list`) and the GitHub PR watcher (REST ETag fast-lane, batched
  GraphQL, and 2-minute safety net).
- **Packaging.** Workspace packages export TypeScript source directly. Only `apps/cli` is bundled
  with `tsdown` into a standalone `dist/bin/openmill.mjs` for GitHub Releases (`install.sh`);
  static assets loaded via `import.meta.url` are copied in `apps/cli/tsdown.config.ts`.
- **Tests and CI.** Keep Vitest tests co-located (`*.test.ts`) and cross-platform (`node:path`,
  `os.tmpdir()`, since CI runs on Ubuntu). Write tests only for pure logic with non-obvious edge
  cases (`packages/core`, `versions.ts`, `pr-query.ts`), real SQLite migrations and round-trips
  (`packages/db`), filesystem safety guards (`skills.ts`), and regressions for real bugs hit in
  practice. Do not write mock-heavy unit tests for CLI wiring, thin process or shell wrappers, or
  orchestration glue that mirror the implementation or assert mock calls; rely on the `verify`
  skill and smoke tests for those.
