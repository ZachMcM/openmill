# Contributing

Read [AGENTS.md](AGENTS.md) for the repo rules: commands, package boundaries, and code and test
conventions.

## Development

Requires Node 24 or later and pnpm.

```sh
pnpm install
pnpm check   # format, lint, typecheck, and test
pnpm build
```

| Path              | Package            | Purpose                                                              |
| ----------------- | ------------------ | -------------------------------------------------------------------- |
| `apps/cli`        | `openmill`         | The standalone CLI bundle (`dist/bin/openmill.mjs`)                  |
| `apps/server`     | `@openmill/server` | The background daemon, T3 Code runner, thread poller, and PR watcher |
| `packages/core`   | `@openmill/core`   | Pure logic: targets, DAG, state machine, scheduling, config, prompts |
| `packages/db`     | `@openmill/db`     | `node:sqlite` (`DatabaseSync`) schema, migrations, and queries       |
| `packages/assets` | `@openmill/assets` | Bundled `verify` skill (`skills/verify/SKILL.md`) and app icon       |

## Releasing

Releases are published as GitHub Releases from `apps/cli`. The `tsdown` build bundles the workspace
packages and runtime dependencies into `apps/cli/dist/bin/openmill.mjs` and copies the `verify`
skill and notification icon into `apps/cli/dist/`.

To cut a release (or prerelease using `-rc.<n>`):

```sh
cd apps/cli && npm version 0.9.0-rc.1 --no-git-tag-version && cd ../..
git commit -am "chore: release 0.9.0-rc.1"
git tag v0.9.0-rc.1
git push origin main v0.9.0-rc.1
```

Pushing a `v*` tag triggers `.github/workflows/release.yml`, which validates the tag against
`apps/cli/package.json`, runs `pnpm check` and `pnpm build`, packages `openmill-<version>.tar.gz`
and `SHA256SUMS`, and publishes the GitHub Release alongside `install.sh`. Tags matching
`vX.Y.Z-rc.<n>` are marked as prereleases automatically.
