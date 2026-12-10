# Security

## Reporting a vulnerability

Report security issues privately through
[GitHub private vulnerability reporting](https://github.com/ZachMcM/openmill/security/advisories/new).
Don't open a public issue for them.

Include the openmill version (`openmill --version`), your OS, steps to reproduce, and what an
attacker could do with the bug.

## Trust model

openmill runs entirely on your machine.

- **No network listener.** The server listens on a Unix socket at `~/.openmill/server.sock` with
  mode `0600` and never binds a TCP port. Any process running as your user can talk to it.
- **Your credentials.** openmill calls `git`, `gh`, and `t3` as you. Agents in T3 Code threads run
  with the same access you have, including push access to your repositories and any MCP servers you
  configured in T3 Code.
- **Local state.** Config, the SQLite database, logs, and worktrees live under `~/.openmill` (or
  `OPENMILL_HOME`). openmill writes nothing to your repositories except the branches its jobs push.
- **Draft PRs only.** Agents open draft PRs. openmill never marks a PR ready for review and never
  merges.

## Follow-ups on public repositories

After a draft PR opens, openmill feeds review threads and failing CI output back into the agent as
follow-up turns. On a public repository, people you don't control can influence that text: a bot
reviewer can summarize an outsider's comment, and CI logs can echo content from the branch or from
tooling. An agent that reads crafted text may change code you didn't ask for.

openmill limits this in two ways:

- It only acts on reviews and threads from repository owners, members, and collaborators, plus the
  bot logins you list in `trusted_bots`. Everyone else is ignored.
- `review_push` defaults to `wait`. The follow-up prompt tells the agent to commit without pushing,
  and the job waits in `awaiting_push` until you run `openmill requeue <id>` or push the branch.
  This is an instruction to the agent, not a hard block, so an agent that ignores it can still
  push.

On public repositories:

- Keep `trusted_bots` short. Only add bots that don't relay comments from untrusted users.
- Leave `review_push` at `wait`. Set `review_push: auto` only on repositories where you trust every
  commenter openmill will act on.
- `ci_push` defaults to `auto`. Consider `openmill config set ci_push wait --repo .` for public
  repositories whose CI output contributors can influence.
- Read each follow-up diff before you run `openmill requeue <id>` to approve a push.
