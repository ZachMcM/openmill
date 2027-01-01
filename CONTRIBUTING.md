# Contributing

Check [AGENTS.md](AGENTS.md) first for the repo rules: commands, package boundaries, and code and
test conventions.

## Development

Requires Node 24 or later and pnpm.

```sh
pnpm install
pnpm check   # format, lint, typecheck, and test
pnpm build
```

Run the CLI from source without touching `~/.openmill`:

```sh
OPENMILL_HOME=$(mktemp -d) node apps/cli/src/index.ts <cmd>
```

| Path              | Package            | Purpose                                                              |
| ----------------- | ------------------ | -------------------------------------------------------------------- |
| `apps/cli`        | `openmill`         | The standalone CLI bundle (`dist/bin/openmill.mjs`)                  |
| `apps/server`     | `@openmill/server` | The state server: jobs, the dependency graph, and SQLite             |
| `apps/worker`     | `@openmill/worker` | The local worker, Rex runner, PR watcher, and SSH setup              |
| `packages/core`   | `@openmill/core`   | Pure logic: targets, DAG, state machine, scheduling, config, prompts |
| `packages/db`     | `@openmill/db`     | `node:sqlite` (`DatabaseSync`) schema, migrations, and queries       |
| `packages/assets` | `@openmill/assets` | Bundled notification icon                                            |

## Pull requests

- Keep PRs focused on one change.
- Run `pnpm check` and `pnpm build` before opening a PR.
- Follow the testing rules in [AGENTS.md](AGENTS.md): add tests for pure edge cases, SQLite
  migrations, filesystem safety guards, and bug regressions, not mock-heavy glue tests.
- Open an issue first for larger changes so we can agree on direction before you write code.
