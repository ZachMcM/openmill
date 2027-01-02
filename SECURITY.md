# Security

## Reporting a vulnerability

Report security issues privately through
[GitHub private vulnerability reporting](https://github.com/ZachMcM/openmill/security/advisories/new).
Don't open a public issue for them.

Include the openmill version (`openmill --version`), your OS, steps to reproduce, and what an
attacker could do with the bug.

## Trust model

openmill runs on your machine, and on a [server you set up over SSH](docs/servers.md) if you add
one.

- **No network listener.** The worker listens on a Unix socket at `~/.openmill/worker.sock`, and the
  server on `~/.openmill/server.sock` on its machine. Both have mode `0600`, and neither binds a
  TCP port. Any process running as your user can talk to them.
- **Shared servers.** Workers reach a shared server through your own SSH login. The server has no
  logins of its own, so anyone who can use that account can read and change every job on it,
  including inline prompts. They can also queue work for connected machines, which run it with your
  access. Only share a server with people you trust that much.
- **Your credentials.** openmill runs `git`, `gh`, and `rex` as you. Agents have the same access you
  do, including push access to your repos and any MCP servers you configured for them.
- **Agent approvals.** Claude Code runs in its `auto` permission mode. Codex runs in its workspace
  sandbox with network access and an automatic approval reviewer. Grok Build and Antigravity run in
  their `auto` modes. OpenCode runs with `--auto`, which approves everything its config doesn't deny,
  and Pi has no approvals, so both can run any command as you.
- **Local state.** Config, the SQLite database, logs, and worktrees all live under `~/.openmill`
  (or `OPENMILL_HOME`). openmill doesn't write anything to your repos except the branches its jobs
  push.
- **Draft PRs only.** Agents open draft PRs. openmill never marks a PR ready for review and never
  merges.

## Follow-ups on public repositories

After a draft PR opens, openmill feeds review threads and failing CI output back into the agent as
follow-up turns. On a public repo, people you don't control can influence that text. A bot
reviewer might summarize an outsider's comment, and CI logs can echo content from the branch or
tooling. If an agent reads crafted text, it could change code you didn't ask for.

openmill guards against this in two ways:

- It only acts on reviews and threads from repo owners, members, and collaborators, plus the bot
  logins you add to `trusted_bots`. Everyone else is ignored.
- `review_push` defaults to `wait`. The follow-up prompt tells the agent to commit without pushing,
  and the job waits in `awaiting_push` until you push the branch yourself or ask the agent to push
  it. That's an instruction to the agent, not a hard block, so an agent that ignores it can
  still push.

On public repos:

- Keep `trusted_bots` short. Only add bots that don't relay comments from untrusted users.
- Leave `review_push` at `wait`. Only set `review_push: auto` on repos where you trust every
  commenter openmill will act on.
- `ci_push` defaults to `auto`. Consider `openmill config set ci_push wait --repo .` for public
  repos where contributors can influence CI output.
- Read each follow-up diff before you push it.
