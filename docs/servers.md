# Servers and workers

How to share one dependency graph between machines, so a job on your laptop can stack on a job
running on your desktop.

Each machine has a **worker**, a background process that runs the jobs you queue there. Each worker
uses one **server**, which stores the jobs and their dependencies. Out of the box that's `local`, a
server the worker starts on the same machine, and you can ignore this page. To share jobs, point
several machines at the same server over SSH.

|          | Server                                         | Worker                                                     |
| -------- | ---------------------------------------------- | ---------------------------------------------------------- |
| How many | One, shared by every machine that uses it      | One per machine                                            |
| Keeps    | Jobs, runs, dependencies, and the state of PRs | `config.json`, git worktrees, and logs                     |
| Runs     | Nothing but itself                             | Rex tabs, agents, `git`, `gh`, GitHub polls, notifications |
| Needs    | Node 24                                        | Everything in [Prerequisites](./installation.md)           |

## What you need

On the machine that will be the server:

- Node 24 or later
- SSH access, with Unix socket forwarding allowed, which is the `sshd` default

It doesn't need `git`, `gh`, Rex, an agent, or openmill itself. openmill copies itself there.

On each machine that runs jobs, you need the usual [prerequisites](./installation.md#prerequisites)
and an SSH login that works without typing a password, such as a key, `ssh-agent`, or Tailscale SSH.
The worker connects in the background, so it can't answer a prompt. The target can be `user@host` or
a `Host` from your SSH config.

## Set up a shared server

Run this on each machine, with the same SSH target:

```sh
openmill server add homelab you@homelab.example.com
```

It checks Node on the host, installs openmill in `~/.openmill` there, starts the server, and then
asks whether to switch to it. If the server is already running, it joins that one. Pass
`--yes` to switch without being asked. The setup wizard offers the same thing under "Remote over
SSH".

```sh
openmill server ls               # your servers, and which one is active
openmill server status           # the connection, and the workers and jobs on the server
openmill server use homelab      # switch to a server you added
openmill server use local        # switch back
openmill server remove homelab   # forget the server, without deleting anything on it
```

One server is active at a time, for every repo on the machine. Each server has its own jobs, and
switching doesn't move them.

**Before you switch.** The worker stops watching its jobs on the server you leave, including their
PRs, until you switch back. openmill warns you if it has any, and without a terminal the switch
needs `--force`. If both servers have a job with the same ID from the same clone, only the job that
created the worktree can use it. The other one fails, so queue it again with a different `--id`.

Other machines see this machine under its hostname. To change that:

```sh
openmill config set workerName laptop
```

## Queue and stack across machines

`openmill add` runs the job on the machine you run it from, with that machine's config, agents, and
`concurrency`. `--deps` can name a job from any machine on the server:

```sh
# on the desktop
openmill add docs/session-store.md --id session-store

# on the laptop, in its own clone of the same repo
openmill add docs/oauth.md --id oauth --deps session-store
```

`oauth` waits for the draft PR of `session-store`, then the laptop fetches that branch from `origin`
and starts there. When `session-store` merges, the laptop rebases `oauth`. It checks the PR on
GitHub itself, so this works even if the desktop is asleep.

Two clones count as the same repo when their `origin` URLs have the same host, owner, and name.
HTTPS and SSH URLs match, but an SSH host alias doesn't match the real hostname, and an SSH port
other than 22 counts as part of the host. A repo with no usable `origin` is known by its path and
can't be shared.

Job IDs are shared too. `openmill ls` gets a `WORKER` column, and `openmill show <id>` has the job's
`worker` and its `session`, which is the Rex session and tab on that machine:

```text
JOB            STATE    WORKER   PR                         UPDATED  REASON
session-store  done     desktop  #41 Add the session store  12m
└─ oauth       running  laptop                              2m
```

To move a job to your machine, cancel it, run `openmill prune`, and add it again once its old worker
has cleaned up. `--force` refuses a started job that belongs to another worker.

## Manage another machine's jobs

`cancel`, `requeue`, and `prune` work on any job on the server, even when its worker is offline:

- **`cancel`** takes effect on the server right away, so the job's dependents are blocked. If the
  worker is offline, its agent keeps running until the worker reconnects and stops it.
- **`requeue`** puts a failed job back in the queue, and its own worker starts it. Only that worker
  can reopen the closed session of a `needs_input` job, so run it on that machine.
- **`prune`** leaves closed and cancelled jobs in the list until their worker has removed their
  worktrees, and says which worker it's waiting for.

If you cancel a job while its machine is offline, `prune` skips it until that worker reconnects and
stops the agent. Run `prune` again after that.

Only a job's own worker launches it, sends follow-ups, and restacks it. If that machine is off, its
jobs wait. [`openmill handoff`](./cli.md#openmill-handoff-id-agent) and [`openmill
attach`](./cli.md#openmill-attach-id) also have to run on the job's own machine.

## Stop and restart

```sh
openmill worker status           # this machine's worker, its tunnel, and its log
openmill worker stop             # stop only this machine's worker, never a server
openmill server stop             # stop the active server for every machine
```

`server stop` also stops the local worker. If other machines are connected, it names them and asks
first, or needs `--force`. Running agents keep going in Rex either way. The next openmill command
starts the worker again, and a worker starts its server when it connects.

If the connection drops, the worker keeps retrying. Agents continue, but openmill starts nothing new
and commands such as `ls` fail with the reason until it's back. If the `local` server crashed, the
next command starts it again.

## Updates

When a worker connects with a newer openmill than the server has, it upgrades and restarts the
server, unless other machines are connected to it. Then it uses the older server as it is, and
`openmill server status` says so. To upgrade it, run `openmill server stop` and then any command
from the updated machine.

openmill never downgrades a server. If the server is newer than your worker, `openmill server
status` tells you. If the two can't work together, commands say which machine to update.

## Run jobs on the server machine too

Install openmill on that machine as usual and keep it on `local`. Its local server is the one other
machines connect to over SSH, so they all share one graph, including any jobs that machine already
has. You can set this up in either order, and adding the server from another machine doesn't
interrupt jobs running there.

If that machine last ran an openmill version that kept the server inside the worker, update it and
run `openmill ls` there once before the first `server add`.

## Troubleshooting

Start with `openmill doctor` and `openmill server status`.

- **"needs Node 24 or later".** openmill looks on the SSH `PATH`, in the Homebrew and `/usr/local`
  locations, and in your login shell.
- **"refused to forward a Unix socket".** Set `AllowStreamLocalForwarding yes` in the host's
  `sshd_config`.
- **"the host key isn't trusted yet".** Run `ssh <target>` once and accept it.
- **"is running its own server inside an older worker".** Run `openmill update` and then `openmill
  ls` on that machine.
- **The server isn't answering.** Run `openmill worker stop`, then any command, to reconnect and
  start the server again.
- **Logs.** The worker writes `~/.openmill/worker.log`. The server writes
  `~/.openmill/server.log` on the machine it runs on.

Anyone who can log in as the server's SSH user can read and change its jobs. See
[Security](../SECURITY.md#trust-model).
