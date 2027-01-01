import { MIN_NODE_MAJOR } from "@openmill/core";

// These run on the remote host, where nothing is installed but sh and Node. Each prints one JSON
// line with this prefix, because login scripts can print around it.
const RESULT_PREFIX = "openmill-remote:";

export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

export function parseResult<T>(output: string): T | undefined {
  const line = output.split("\n").findLast((text) => text.startsWith(RESULT_PREFIX));

  return line === undefined ? undefined : (JSON.parse(line.slice(RESULT_PREFIX.length)) as T);
}

const PRELUDE = `
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { DatabaseSync } = require("node:sqlite");
const [, home, ...args] = process.argv;
const uploaded = path.join(home, "bin", "openmill.mjs");
// Where install.sh puts a full install, on a host that also runs its own jobs.
const installed = path.join(home, "current", "dist", "bin", "openmill.mjs");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const finish = (result) => {
  fs.writeSync(1, "${RESULT_PREFIX}" + JSON.stringify(result) + String.fromCharCode(10));
  process.exit(0);
};
// Keeps other machines from changing this server at the same time. The OS drops the
// lock when we exit, and the global keeps garbage collection from dropping it sooner.
const lockSetup = () => {
  const lock = new DatabaseSync(path.join(home, "setup.lock"));
  lock.exec("PRAGMA busy_timeout = 30000; BEGIN EXCLUSIVE");
  globalThis.setupLock = lock;
};
const bundleVersion = (file) => {
  if (!fs.existsSync(file)) return null;
  const run = spawnSync(process.execPath, [file, "--version"], { encoding: "utf8", timeout: 15000 });
  return run.status === 0 ? run.stdout.trim() : null;
};
const versionParts = (version) => {
  const match = /^v?(\\d+)\\.(\\d+)\\.(\\d+)(?:-rc\\.(\\d+))?$/.exec(version ?? "");
  return match ? match.slice(1).map((part) => (part === undefined ? Infinity : Number(part))) : [-1];
};
const isNewer = (left, right) => {
  const [a, b] = [versionParts(left), versionParts(right)];
  const index = a.findIndex((part, at) => part !== b[at]);
  return index !== -1 && a[index] > b[index];
};
// The newest openmill on this host, whichever way it got here.
const bestBundle = () => {
  const [ours, theirs] = [uploaded, installed].map((file) => ({ file, version: bundleVersion(file) }));
  return isNewer(theirs.version, ours.version) ? theirs : ours;
};
const request = (method, route) =>
  new Promise((resolve) => {
    const req = http.request(
      { socketPath: path.join(home, "server.sock"), method, path: route, timeout: 2000 },
      (res) => {
        let body = "";
        res.on("data", (chunk) => (body += chunk));
        res.on("error", () => resolve(null));
        res.on("end", () => {
          try {
            resolve(res.statusCode === 200 ? JSON.parse(body) : null);
          } catch {
            resolve(null);
          }
        });
      },
    );
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", () => resolve(null));
    req.end();
  });
const runningServer = async (workerId) => {
  const status = await request("GET", "/status");
  return status && {
    version: status.version,
    protocolVersion: status.protocolVersion ?? null,
    otherWorkers: (status.workers ?? [])
      .filter((worker) => worker.online && worker.id !== workerId)
      .map((worker) => worker.name),
  };
};
const lockOwner = () => {
  try {
    const pid = Number(fs.readFileSync(path.join(home, "server.pid"), "utf8").trim());
    if (!Number.isInteger(pid) || pid <= 0) return null;
    try {
      process.kill(pid, 0);
    } catch (error) {
      if (error.code !== "EPERM") return null;
    }
    return pid;
  } catch {
    return null;
  }
};
`;

function nodeProgram(body: string): string {
  return `${PRELUDE}(async () => {${body}})();`;
}

const PROBE = nodeProgram(`
  finish({
    home,
    node: process.execPath,
    installedVersion: bestBundle().version,
    running: await runningServer(args[0]),
  });
`);

// Another machine can install after our probe, so the version is checked again under the lock.
const INSTALL = nodeProgram(`
  const [upload, expected, clientVersion] = args;
  lockSetup();
  const version = bundleVersion(upload);
  if (version !== clientVersion || (bestBundle().version ?? "") !== expected) {
    fs.rmSync(upload, { force: true });
    finish({ uploaded: version });
  }
  fs.chmodSync(upload, 0o700);
  fs.renameSync(upload, uploaded);
  finish({ uploaded: version });
`);

// Only stops the version we decided to replace, in case another machine already upgraded it, and only
// while no other worker uses it. Otherwise the caller looks again and decides with what it finds.
const STOP = nodeProgram(`
  const [expected, workerId] = args;
  lockSetup();
  const current = await runningServer(workerId);
  if (current?.version === expected && current.otherWorkers.length === 0) {
    await request("POST", "/shutdown");
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      const running = await runningServer();
      if (running ? running.version !== expected : lockOwner() === null) finish({ stopped: true });
      await sleep(100);
    }
    finish({ stopped: false });
  }
  finish({ stopped: true });
`);

// The host's own worker starts its server without the setup lock, so a held server.pid can mean a
// server that is about to answer. One that never does belongs to an openmill version that ran the
// server inside its worker.
//
// Jobs from before workers existed have no owner until that machine's own worker claims them, so a
// shared server would leave them stuck.
const START = nodeProgram(`
  lockSetup();
  if (await runningServer()) finish({ started: true });
  const graceEnd = Date.now() + 5000;
  while (lockOwner() !== null) {
    if (await runningServer()) finish({ started: true });
    if (Date.now() > graceEnd) finish({ started: false, reason: "local" });
    await sleep(100);
  }
  const dbPath = path.join(home, "openmill.db");
  if (fs.existsSync(dbPath)) {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    const columns = db.prepare("SELECT name FROM pragma_table_info(?)").all("jobs");
    const owned = columns.some((column) => column.name === "workerId");
    if (
      columns.length > 0 &&
      db.prepare("SELECT 1 FROM jobs" + (owned ? " WHERE workerId IS NULL" : "") + " LIMIT 1").get()
    ) {
      finish({ started: false, reason: "unclaimed" });
    }
    db.close();
  }
  const logPath = path.join(home, "server.log");
  const log = fs.openSync(logPath, "a", 0o600);
  const logStart = fs.fstatSync(log).size;
  let exited = false;
  const child = spawn(process.execPath, [bestBundle().file, "server", "run"], {
    cwd: home,
    detached: true,
    stdio: ["ignore", log, log],
    env: { ...process.env, OPENMILL_HOME: home },
  });
  child.on("error", () => (exited = true));
  child.on("exit", () => (exited = true));
  child.unref();
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline && !(exited && lockOwner() === null)) {
    if (await runningServer()) finish({ started: true });
    await sleep(100);
  }
  if (exited && lockOwner() !== null) finish({ started: false, reason: "local" });
  finish({
    started: false,
    reason: "failed",
    log: fs.readFileSync(logPath).subarray(logStart).toString("utf8").trim().split("\\n").slice(-20).join("\\n"),
  });
`);

// A non-interactive SSH shell often lacks the PATH that Homebrew or nvm set up, so look further
// before reporting that Node is missing.
export function probeScript(remoteHome?: string, workerId = ""): string {
  return `home=${remoteHome === undefined ? '"$HOME/.openmill"' : shellQuote(remoteHome)}
found=
use_node() {
  [ -n "$1" ] || return 1
  version=$("$1" -v </dev/null 2>/dev/null) || return 1
  found=\${found:-$version}
  major=\${version#v}
  [ "\${major%%.*}" -ge ${MIN_NODE_MAJOR} ] 2>/dev/null || return 1
  node=$1
}
login_node() {
  "\${SHELL:-/bin/sh}" -lic "command -v node" </dev/null 2>/dev/null | tail -n 1
}
if use_node "$(command -v node)" ||
  use_node /opt/homebrew/bin/node ||
  use_node /usr/local/bin/node ||
  use_node "$(login_node)"; then
  exec "$node" -e ${shellQuote(PROBE)} -- "$home" ${shellQuote(workerId)} </dev/null
fi
printf '${RESULT_PREFIX}{"node":null,"found":"%s"}\\n' "$found"
`;
}

const PROGRAMS = { install: INSTALL, stop: STOP, start: START };

export function programScript(
  program: keyof typeof PROGRAMS,
  { node, home, args = [] }: { node: string; home: string; args?: string[] },
): string {
  const words = [node, "-e", PROGRAMS[program], "--", home, ...args].map(shellQuote);

  return `exec ${words.join(" ")} </dev/null\n`;
}

// Takes the bundle on stdin, so the script has to be an argument. The remote login shell can be
// fish, whose quoting differs once quotes are nested, so paths are passed as their own words. Uploads
// that a dropped connection left behind are removed first.
export function uploadCommand(path: string): string {
  const script =
    'umask 077; dir=$(dirname "$1"); mkdir -p "$dir" || exit 1; find "$dir" -name "openmill.*.tmp.mjs" -mmin +60 -exec rm -f {} + 2>/dev/null; cat > "$1"';

  return ["sh", "-c", script, "sh", path].map(shellQuote).join(" ");
}
