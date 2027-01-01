import { execFile } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { resolvePaths, type Paths, type WorkerStatus } from "@openmill/core";
import { createStateClient, listenUnixSocket } from "@openmill/server/client";
import { getJob, insertJob, openDb } from "@openmill/server/testing";
import { createClient } from "@openmill/worker/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import pkg from "../package.json" with { type: "json" };

// These run the real CLI, worker, and server as separate processes.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const ENTRY = fileURLToPath(new URL("index.ts", import.meta.url));

// Stands in for ssh by running the command, or forwarding the socket, on this machine.
const FAKE_SSH = `#!/bin/sh
forward=
while [ $# -gt 0 ] && [ "$1" != "--" ]; do
  [ "$1" = "-L" ] && forward=$2
  shift
done
shift 2
unset OPENMILL_HOME
export HOME="$FAKE_SSH_HOME"
[ -n "$forward" ] && exec "$FAKE_SSH_NODE" -e '
  const net = require("node:net");
  const [from, to] = process.argv[1].split(":");
  net.createServer((client) => {
    const server = net.connect(to);
    client.pipe(server).pipe(client);
    client.on("error", () => server.destroy());
    server.on("error", () => client.destroy());
  }).listen(from);
' "$forward"
exec sh -c "$1"
`;

interface Machine {
  paths: Paths;
  run(...args: string[]): Promise<{ code: number; output: string }>;
  status(): Promise<WorkerStatus | undefined>;
  serverPid(): number;
}

let root: string;
let machines: Machine[];
let legacy: Server | undefined;

function machine(name: string): Machine {
  const userHome = join(root, name);
  const paths = resolvePaths(join(userHome, ".openmill"));

  mkdirSync(paths.home, { recursive: true });
  writeFileSync(paths.config, JSON.stringify({ workerName: name }));

  const env = {
    ...process.env,
    PATH: `${join(root, "bin")}${delimiter}${process.env.PATH}`,
    OPENMILL_HOME: paths.home,
    FAKE_SSH_HOME: join(root, "a"),
    FAKE_SSH_NODE: process.execPath,
  };
  const created: Machine = {
    paths,
    run: (...args) =>
      new Promise((resolve) => {
        execFile(process.execPath, [ENTRY, ...args], { env }, (error, stdout, stderr) =>
          resolve({ code: error ? Number(error.code) : 0, output: stdout + stderr }),
        );
      }),
    status: () =>
      createClient(paths.workerSocket)
        .status()
        .catch(() => undefined),
    serverPid: () => Number(readFileSync(paths.pid, "utf8")),
  };

  machines.push(created);

  return created;
}

function isAlive(pid: number): boolean {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
}

async function until(label: string, check: () => unknown): Promise<void> {
  const deadline = Date.now() + 15_000;

  while (Date.now() < deadline) {
    if (await check()) {
      return;
    }

    await sleep(50);
  }

  throw new Error(`timed out waiting for ${label}`);
}

async function ok(result: Promise<{ code: number; output: string }>): Promise<string> {
  const { code, output } = await result;

  if (code !== 0) {
    throw new Error(output);
  }

  return output;
}

function seedJob(paths: Paths, id: string, owner?: { workerId: string; workerName: string }) {
  const db = openDb(paths.db);

  try {
    return insertJob(db, {
      id,
      repoId: "/repo",
      repoPath: "/repo",
      targetKind: "prompt",
      targetRef: "hi",
      branchName: `openmill/${id}`,
      worktreePath: `/wt/${id}`,
      runner: "rex",
      state: "cancelled",
      ...owner,
    }).key;
  } finally {
    db.close();
  }
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "om-")));
  machines = [];

  const bin = join(root, "bin");

  mkdirSync(bin);

  for (const [name, script] of [
    ["ssh", FAKE_SSH],
    ["rex", "#!/bin/sh\nexit 1\n"],
    ["gh", "#!/bin/sh\nexit 1\n"],
  ] as const) {
    writeFileSync(join(bin, name), script);
    chmodSync(join(bin, name), 0o755);
  }
});

afterEach(async () => {
  await new Promise<void>((resolve) => (legacy ? legacy.close(() => resolve()) : resolve()));
  legacy = undefined;

  // The last machine added may use the first one's server.
  for (const { run } of machines.toReversed()) {
    await run("worker", "stop");
  }

  for (const { paths } of machines) {
    await createStateClient({ socketPath: paths.socket })
      .shutdown()
      .catch(() => {});
    await until("the server to stop", () => !existsSync(paths.pid));
  }

  rmSync(root, { recursive: true, force: true });
});

it("runs the server in its own process, which outlives the worker and migrates old jobs", async () => {
  const a = machine("a");

  seedJob(a.paths, "old-job");

  // Commands that start the worker at the same time all end up on the same one.
  for (const output of await Promise.all([1, 2, 3].map(() => ok(a.run("ls", "--all"))))) {
    expect(output).toContain("old-job");
  }

  const status = await a.status();

  expect(status).toMatchObject({ activeServer: "local", serverConnected: true, tunnel: null });
  expect(a.serverPid()).not.toBe(status?.pid);

  const { jobs } = await createStateClient({ socketPath: a.paths.socket }).jobs.list({
    all: "true",
  });

  expect(jobs.find((job) => job.id === "old-job")).toMatchObject({
    workerId: status?.workerId,
    workerName: "a",
  });

  const pid = a.serverPid();

  expect(await ok(a.run("worker", "stop"))).toContain("local server was left running");
  expect(await ok(a.run("server", "status"))).toContain("local (this machine)");
  await ok(a.run("ls"));
  expect(a.serverPid()).toBe(pid);

  await ok(a.run("server", "stop"));
  expect(existsSync(a.paths.pid)).toBe(false);
  expect(existsSync(a.paths.workerPid)).toBe(false);
  await ok(a.run("ls"));
  expect((await a.status())?.serverConnected).toBe(true);
});

it("leaves jobs without an owner alone unless it was asked to migrate", async () => {
  const a = machine("a");
  const key = seedJob(a.paths, "old-job");
  const running = a.run("server", "run");
  const client = createStateClient({ socketPath: a.paths.socket });

  await until("the server", () => client.status().catch(() => undefined));
  await client.shutdown();
  await running;

  const db = openDb(a.paths.db);

  expect(getJob(db, key)?.workerId).toBeNull();
  db.close();
});

it("keeps the worker running through a server crash and reconnects", async () => {
  const a = machine("a");

  await ok(a.run("ls"));

  const workerPid = (await a.status())?.pid;

  process.kill(a.serverPid(), "SIGKILL");
  await until("the worker to notice", async () => (await a.status())?.serverConnected === false);

  // The worker doesn't restart it, but the next command does.
  await sleep(3_000);
  expect((await a.status())?.serverVersion).toBeNull();
  await ok(a.run("ls"));
  expect(await a.status()).toMatchObject({ pid: workerPid, serverConnected: true });

  process.kill(a.serverPid(), "SIGKILL");
  await until("the worker to notice", async () => (await a.status())?.serverConnected === false);
  void a.run("server", "run", "--migrate-local");
  await until("the worker to reconnect", async () => (await a.status())?.serverConnected);
  expect((await a.status())?.pid).toBe(workerPid);
});

it("stays stopped when two commands had just restarted the server at once", async () => {
  const a = machine("a");

  await ok(a.run("ls"));
  process.kill(a.serverPid(), "SIGKILL");
  await Promise.all([ok(a.run("ls")), ok(a.run("ls"))]);
  await ok(a.run("server", "stop"));

  // The server that lost the race must not start now.
  await sleep(1_500);
  expect(existsSync(a.paths.pid)).toBe(false);
});

it("stops the worker when a daemon from before the split takes over the socket", async () => {
  const a = machine("a");
  let shutdowns = 0;

  await ok(a.run("ls"));

  const workerPid = (await a.status())?.pid as number;

  process.kill(a.serverPid(), "SIGKILL");
  rmSync(a.paths.pid, { force: true });
  legacy = createServer((request, response) => {
    shutdowns += request.url === "/shutdown" ? 1 : 0;
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ version: "0.0.1", pid: process.pid, running: 0, queued: 0 }));
  });
  await listenUnixSocket(legacy, a.paths.socket);

  await until("the worker to exit", () => !isAlive(workerPid));
  expect(shutdowns).toBe(0);
  expect(readFileSync(a.paths.workerLog, "utf8")).toContain("took over");
});

it("lets another machine share a running local server over SSH", async () => {
  const a = machine("a");
  const b = machine("b");
  const bundle = join(a.paths.home, "current", "dist", "bin", "openmill.mjs");

  // A full install on the host, so nothing has to be uploaded.
  mkdirSync(join(bundle, ".."), { recursive: true });
  writeFileSync(bundle, `console.log("${pkg.version}");`);
  await ok(a.run("ls"));

  const before = { server: a.serverPid(), worker: (await a.status())?.pid };
  const workerId = (await a.status())?.workerId as string;

  seedJob(a.paths, "from-a", { workerId, workerName: "a" });
  await ok(b.run("server", "add", "shared", "me@a", "--yes"));
  expect(await ok(b.run("ls", "--all"))).toContain("from-a");
  expect({ server: a.serverPid(), worker: (await a.status())?.pid }).toEqual(before);
  expect(existsSync(join(a.paths.home, "bin", "openmill.mjs"))).toBe(false);
  expect(existsSync(b.paths.pid)).toBe(false);

  const online = (await a.status())?.workers.filter((worker) => worker.online);

  expect(online?.map(({ name }) => name)).toEqual(["a", "b"]);

  const refused = await a.run("server", "stop");

  expect(refused.code).toBe(1);
  expect(refused.output).toContain("b is connected");
  expect((await a.status())?.pid).toBe(before.worker);

  await ok(a.run("server", "stop", "--force"));
  expect(existsSync(a.paths.pid)).toBe(false);
});
