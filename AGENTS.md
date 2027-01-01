# AGENTS.md

openmill is a local job runner for coding agents. Jobs run in Rex. The CLI queues GitHub issue,
Linear, Jira, or Notion URLs, local markdown files, or inline prompts. A background worker on each
machine drives its jobs through Rex tabs to draft PRs, and a state server, in-process or on another
machine over SSH, holds the jobs and their dependency graph.

## Layout

| Path              | Package            | Role                                                                                         |
| ----------------- | ------------------ | -------------------------------------------------------------------------------------------- |
| `packages/core`   | `@openmill/core`   | Pure logic: target parsing, DAG, state machine, scheduling, config, prompts, API, paths      |
| `packages/db`     | `@openmill/db`     | `node:sqlite` (`DatabaseSync`) schema, `PRAGMA user_version` migrations, queries             |
| `packages/assets` | `@openmill/assets` | Bundled notification icon                                                                    |
| `apps/server`     | `@openmill/server` | State server and local worker: Hono + SSE over unix sockets, scheduler, Rex, `git`/`gh`, SSH |
| `apps/cli`        | `openmill`         | Commander CLI, `server`, `worker`, `config`, SSE watch view, `install`, `update`             |

`apps/server/src` holds two processes:

- **State server**, in `state/`: SQLite, the dependency graph, worker presence, and the Hono routes
  and SSE that workers use, with `state/client.ts` as the typed `StateClient`. It must not import
  `git`, `gh`, a runner, the notifier, or the config store.
- **Worker**, everything else, wired together by `daemon.ts`: `worker/` (the synced copy of server
  state, pending cancels and prunes, legacy migration), `http/` (the app on `worker.sock`, its typed
  client, and the socket transport both processes use), `mill/` (scheduler and job lifecycle),
  `github/` (PR watcher and GitHub API), `runner/` (the `Runner` interface in `types.ts`, `rex/`,
  and the session watcher), `notifier/` (desktop notifications), and `ssh/` (remote server setup and
  the tunnel).

`sys/` has shared helpers: process exec, `git`, events, socket locks, and the config store. Package
exports:

- `@openmill/server`: `startWorker`, `startStateServer`, their `run*Foreground` versions, the SSH
  setup helpers, legacy daemon helpers, and `requireRex`.
- `@openmill/server/client`: the CLI's typed worker client (`client.<resource>.<action>`),
  `createStateClient`, and `ApiClientError`.
- `@openmill/server/config`: config persistence and worker identity.

`apps/cli/src/program.ts` only registers commands, and `index.ts` runs them. Each command lives in
`src/commands/`, and shared helpers live in `src/lib/`. The commands are `add`, `adopt`, `ls`,
`watch`, `show`, `cancel`, `requeue`, `handoff`, `needs-input`, `prune`, `config`, `prompt`, `runner`,
`skill`, `server`, `worker`, `install`, `doctor`, `update`, and `uninstall`.

## Commands

Use `pnpm` across the workspace.

- `pnpm install` installs dependencies.
- `pnpm check` runs format check (`oxfmt`), lint (`oxlint`), typecheck, and Vitest tests.
- `pnpm build` builds the workspace and bundles the standalone CLI via `tsdown`.
- `pnpm format` and `pnpm lint:fix` auto-fix formatting and lint issues.
- `pnpm --filter <name> <script>` targets a single package.
- `OPENMILL_HOME=$(mktemp -d) node apps/cli/src/index.ts <cmd>` runs the CLI from source without
  touching `~/.openmill`.

Review `skills/openmill/SKILL.md` when queueing, dependency, or lifecycle commands change.

## Architecture notes

- **Dependency direction.** `core`, `db`, and `assets` have no workspace dependencies. `core` stays
  pure with no disk or network I/O. Only the state server opens SQLite, apart from the worker's
  startup migration of the local database. `cli` talks to the worker through the typed domain client
  (`@openmill/server/client`), and the worker talks to the state server through `StateClient`.
  Shared request/response Zod schemas, response and SSE payload types (`api.ts`), and path
  resolution (`paths.ts`) live in `core`.
- **File size.** `oxlint` enforces a 500-line ceiling (`max-lines`) on source files; tests are
  exempt. Split a file by responsibility before it reaches the limit.
- **Runtime and transport.** Node 24+ ESM. State lives under `~/.openmill` (overridden by
  `OPENMILL_HOME`, resolved via `resolvePaths()`). The worker listens on `worker.sock` and a
  standalone state server on `server.sock`, both `0600` unix sockets serving JSON routes and SSE,
  never TCP.
- **Active server.** `activeServer` in `config.json` picks one server for the whole machine. For
  `local`, the worker hosts the state app in-process and holds `server.pid`, so a standalone server
  can't open the same database. Otherwise `ssh/` installs or upgrades the bundle on the host, starts
  the server, and keeps one `ssh -N -L` process that forwards a local socket to the remote
  `server.sock`. Never downgrade or restart a newer remote server. Bump `PROTOCOL_VERSION` when a
  change to the state API would break an older worker or server.
- **Job ownership.** A job belongs to the worker that queued it (`workerId`), and only that worker
  touches its worktree, session, or branch. Another worker can cancel or prune it, which sets
  `pendingAction` for the owner to carry out. Jobs are unique by `repoId`, the normalized `origin`.
  `repoPath` and `worktreePath` are only valid on the owner's machine.
- **Local config.** `config.json` belongs to the worker's machine. `openmill config`, `runner`, and
  `prompt` read and write it directly, without the worker, which reloads it when it changes. The
  state server never reads it, so the worker sends resolved settings with each request.
- **Execution model.** The scheduler is event-driven, fed by two loops in `apps/server`: the session
  watcher and the GitHub PR watcher (REST ETag fast-lane, batched GraphQL, and 2-minute safety net).
  `rex events` wakes the session watcher, with a 30-second backup check.
- **Runners.** A job stores its runner when it is added, and everything after that uses the job's
  runner, never the config setting. Runner-specific behavior belongs behind the `Runner` interface.
  `RUNNERS` lists the ones new jobs can use, which is only Rex for now. `RecordedRunner` adds T3
  Code, which only finished jobs from older versions have. It has no `Runner`, so those jobs can be
  listed and shown but never run. Always pass `runner` to `insertJob`, because the column still
  defaults to `t3`. `threadId` is the runner's ID for a job's session, which is the block ID in Rex.
  `threadLink` and `runnerRunId` only hold T3 Code history, so never write them for a new job.
- **Server factories.** Pass static daemon objects (`stateClient`, `runners`, `github`, the config
  store) directly. Use function parameters for outbound events, named `on<Event>`, and for narrow
  policy or projection hooks that cross a domain boundary, such as `recheckAt` and `targets`.
- **Packaging.** Workspace packages export TypeScript source directly. Only `apps/cli` is bundled
  with `tsdown` into a standalone `dist/bin/openmill.mjs` for GitHub Releases (`install.sh`);
  static assets loaded via `import.meta.url` are copied in `apps/cli/tsdown.config.ts`.
- **Tests and CI.** Keep Vitest tests co-located (`*.test.ts`) and cross-platform (`node:path`,
  `os.tmpdir()`, since CI runs on Ubuntu). Write tests only for pure logic with non-obvious edge
  cases (`packages/core`, `versions.ts`, `pr-query.ts`), real SQLite migrations and round-trips
  (`packages/db`), and regressions for real bugs hit in practice. Do not write mock-heavy unit tests
  for CLI wiring, thin process or shell wrappers, or orchestration glue that mirror the
  implementation or assert mock calls; rely on the `verify` skill and smoke tests for those.
