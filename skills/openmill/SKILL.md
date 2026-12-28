---
name: openmill
description: Queue, stack, and manage coding-agent jobs with the openmill CLI. Use when the user asks to hand work to openmill, queue one or more tasks as background jobs, stack dependent jobs, or check on, cancel, or requeue openmill jobs. Not for implementing a job you were given, or for working on openmill's own code.
---

# openmill

openmill runs each queued job in its own git worktree with its own agent, which opens a draft PR.
openmill then watches CI and reviews, and restacks child PRs when a parent merges.

Use the `openmill` CLI directly. For routine queueing, don't read openmill's source, check its
version, or probe `--help`.

## Before you queue

Run `openmill ls --repo .` and work out how the new jobs relate to the active ones, even if the user
didn't mention them. Then decide what to stack.

`--deps` creates stacked PRs:

- A child waits until its parent opens a draft PR, then branches from the parent's branch and
  targets it. It does not wait for the parent to merge.
- Each PR has one base branch, so a job's dependencies must form a single ancestor chain. If `c`
  depends on both `a` and `b`, then one of those must already depend on the other. Usually you only
  need to name the direct parent.

Stack a job when it builds on another job or would likely conflict with it. Keep unrelated work
parallel. A stacked job is tied to a branch that may still change in review, and it can't start if
its parent stalls. If the user wants to wait for a merge, tell them `--deps` doesn't do that, and
queue the job after the merge instead.

Use your judgment instead of asking about every edge.

## Queue

For one job, pass a ticket URL, a local markdown file, or a prompt:

```sh
openmill add docs/auth.md
openmill add -p "Add rate limiting to POST /login" --id rate-limit --deps auth
```

For several jobs, make one batch call. It queues every job or none:

```sh
openmill add --batch - <<'JSON'
{
  "jobs": [
    { "id": "session-store", "prompt": "Move sessions from memory to Redis" },
    { "id": "oauth-login", "target": "docs/oauth.md", "deps": ["session-store"] },
    { "id": "fix-footer", "prompt": "Fix the broken links in the site footer" }
  ]
}
JSON
```

The agent starts without your conversation, so put the context it needs in the prompt or file. Set
an `id` when another job depends on it. `deps` can also name jobs openmill already has.

Jobs use the runner, agent, model, and effort the user configured. Leave them out unless the user asks
for something else. Then pass only what they named, with `--runner`, `--agent`, `--model`, and
`--effort`, or the same keys in batch JSON:

- Rex needs an agent: `claude`, `codex`, `pi`, `grok`, or `agy`.
- On T3 Code, an agent needs a model, and an effort needs both.
- Another runner doesn't inherit the configured agent, model, or effort. Another agent doesn't inherit
  the model or effort.
- Model names are passed through unchecked. If a required one is missing, ask the user instead of
  guessing.

## After you queue

Run `openmill ls --repo .` once to check the tree. Report what you queued, and briefly explain any
stacking choice that isn't obvious. Don't poll afterward unless the user asks.

- An `awaiting_push` job has commits waiting for the user to review and push, with git, their
  editor, or the job's session. openmill detects the push. Never push unreviewed commits for the
  user unless they explicitly ask.
- Ask before you run `openmill cancel` or `openmill add --force`. Force replaces a job from scratch.

For config or any other flag, run `openmill <command> --help`.
