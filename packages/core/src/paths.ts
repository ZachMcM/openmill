import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { basename, join } from "node:path";

export interface Paths {
  home: string;
  db: string;
  config: string;
  notifierApp: string;
  notifierAppHash: string;
  configSchema: string;
  socket: string;
  pid: string;
  lock: string;
  log: string;
  workerId: string;
  workerSocket: string;
  workerPid: string;
  workerLog: string;
  tunnelsDir: string;
  worktreesDir: string;
  rexSession: string;
  installedSkills: string;
}

export function resolvePaths(home?: string): Paths {
  const root = home ?? process.env.OPENMILL_HOME ?? join(homedir(), ".openmill");

  return {
    home: root,
    db: join(root, "openmill.db"),
    config: join(root, "config.json"),
    notifierApp: join(root, "Openmill.app"),
    notifierAppHash: join(root, "Openmill.app.sha256"),
    configSchema: join(root, "config.schema.json"),
    socket: join(root, "server.sock"),
    pid: join(root, "server.pid"),
    lock: join(root, "server.lock"),
    log: join(root, "server.log"),
    workerId: join(root, "worker-id"),
    workerSocket: join(root, "worker.sock"),
    workerPid: join(root, "worker.pid"),
    workerLog: join(root, "worker.log"),
    tunnelsDir: join(root, "tunnels"),
    worktreesDir: join(root, "worktrees"),
    rexSession: join(root, "rex-session"),
    installedSkills: join(root, "installed-skills.json"),
  };
}

function repoDirName(repoPath: string): string {
  return `${basename(repoPath)}-${shortHash(repoPath)}`;
}

function shortHash(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 8);
}

export function worktreePathForDir(worktreesDir: string, repoPath: string, id: string): string {
  return join(worktreesDir, repoDirName(repoPath), id);
}

export function worktreePath(paths: Paths, repoPath: string, id: string): string {
  return worktreePathForDir(paths.worktreesDir, repoPath, id);
}

export function branchName(id: string): string {
  return `openmill/${id}`;
}
