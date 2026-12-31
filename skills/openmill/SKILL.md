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

Jobs use the agent, model, and effort the user configured. Leave them out unless the user asks for
something else. Then pass only what they named, with `--agent`, `--model`, and `--effort`, or the
same keys in batch JSON:

- Every job needs an agent: `claude`, `codex`, `pi`, `grok`, or `agy`.
- Another agent doesn't inherit the configured model or effort.
- Model names are passed through unchecked, so don't guess one. If no agent is configured, ask the
  user which to use.
- Rex is the only runner, so `--runner` isn't needed. Jobs that ran in T3 Code are history. They
  can't be requeued.

## After you queue

Run `openmill ls --repo .` once to check the tree. Report what you queued, and briefly explain any
stacking choice that isn't obvious. Don't poll afterward unless the user asks.

- An `awaiting_push` job has commits waiting for the user to review and push, with git, their
  editor, or the job's session. openmill detects the push. Never push unreviewed commits for the
  user unless they explicitly ask.
- A `needs_input` job may be waiting for the user to make a decision, even if its PR is open. Tell
  the user the reason from `openmill ls`, and have them locate the job's session with `openmill
  show <id>` and reply there. Don't answer for them, and don't requeue the job unless they say to
  (requeueing reopens a closed session if no PR is open or a question is pending, or clears the
  question and moves the job to `done` once a PR exists and the session is open).
- `openmill needs-input` is for the agent working on a job. Don't run it to manage jobs.
- If a `failed` or `needs_input` job's agent can't finish, such as after a usage limit, another agent
  can continue in the same worktree with `openmill requeue <id> --agent <name>`. It also takes
  `--model` and `--effort`, and drops any pending question. Ask the user first, and which agent to
  use.
- Ask before you run `openmill cancel` or `openmill add --force`. Force starts the job over with its
  original prompt and forgets its PR, so don't use it to switch agents.

For config or any other flag, run `openmill <command> --help`.
