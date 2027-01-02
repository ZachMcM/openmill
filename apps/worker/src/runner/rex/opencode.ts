import { spawn } from "node:child_process";
import { once } from "node:events";
import { open } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { openCodeModelError, parseOpenCodeModel } from "@openmill/core";
import { z } from "zod";
import { errorDetail, exec } from "../../sys/exec.ts";
import { gitDirs } from "../../sys/git.ts";

const REQUEST_TIMEOUT_MS = 30_000;
const EXPORT_TIMEOUT_MS = 60_000;

const STOP_TIMEOUT_MS = 15_000;
const STOP_POLL_MS = 250;

const sessionSchema = z.object({
  id: z.string(),
  time: z.object({ busy: z.number().optional(), idle: z.number().optional() }),
});

const sessionResponse = z.object({ data: sessionSchema });
const jobsResponse = z.object({ data: z.array(z.object({ id: z.string() })) });
const childrenResponse = z.object({ data: z.array(sessionSchema) });

type OpenCodeSession = z.infer<typeof sessionSchema>;

interface ModelSettings {
  model?: string | null;
  effort?: string | null;
}

// OpenCode accepts any ID that starts with "ses".
export function openCodeSessionId(uuid: string): string {
  return `ses_${uuid.replaceAll("-", "")}`;
}

// OpenCode calls the effort a variant of the model.
function modelRef({ model = null, effort }: ModelSettings) {
  const parsed = parseOpenCodeModel(model);

  if (!parsed) {
    throw new Error(openCodeModelError(model));
  }

  const variant = effort ?? parsed.variant;

  return { providerID: parsed.providerID, id: parsed.id, ...(variant ? { variant } : {}) };
}

// Goes through OpenCode's background service, which also runs the turns of every job's tab. Starting
// a second server would let both run the same session.
function request(method: "get" | "post", path: string, body?: unknown): Promise<string> {
  const data = body === undefined ? [] : ["--data", JSON.stringify(body)];

  return exec("opencode", ["api", method, path, ...data], homedir(), {
    timeoutMs: REQUEST_TIMEOUT_MS,
  });
}

function sessionPath(sessionId: string): string {
  return `/api/session/${encodeURIComponent(sessionId)}`;
}

// Without the service, every tab runs its own server, and openmill can't reach the turns in it.
export async function requireOpenCodeService(): Promise<void> {
  const disabled = await exec("opencode", ["service", "get", "disabled"], homedir(), {
    timeoutMs: REQUEST_TIMEOUT_MS,
  });

  if (disabled.trim() === "true") {
    throw new Error(
      "openmill needs OpenCode's background service, which is turned off. Turn it on with opencode service unset disabled",
    );
  }
}

// OpenCode's interface has no model flag, and can start a new session's prompt on another model than
// the configured one while providers load. It always keeps the model saved in the session.
export async function createOpenCodeSession(
  sessionId: string,
  worktreePath: string,
  settings: ModelSettings,
): Promise<void> {
  const body = {
    id: sessionId,
    model: modelRef(settings),
    location: { directory: worktreePath },
  };

  await request("post", "/api/session", body).catch((error: unknown) => {
    throw new Error(`creating the job's OpenCode session failed: ${errorDetail(error)}`, {
      cause: error,
    });
  });
}

function isMissing(error: unknown): boolean {
  return /^HTTP 404\b/m.test(errorDetail(error));
}

// Sets the model a resumed session continues with. Resolves to false when the session is gone, for
// which `opencode --session` would silently start an empty one.
export async function updateOpenCodeSession(
  sessionId: string,
  settings: ModelSettings,
): Promise<boolean> {
  try {
    await request("post", `${sessionPath(sessionId)}/model`, { model: modelRef(settings) });

    return true;
  } catch (error) {
    if (isMissing(error)) {
      return false;
    }

    throw new Error(`looking up the job's OpenCode session failed: ${errorDetail(error)}`, {
      cause: error,
    });
  }
}

// A turn that a restart of the service interrupted stays busy until the service resumes it.
export function isBusy({ time: { busy, idle = -1 } }: OpenCodeSession): boolean {
  return busy !== undefined && busy > idle;
}

async function readTree(sessionId: string): Promise<OpenCodeSession[]> {
  const { data: root } = sessionResponse.parse(
    JSON.parse(await request("get", sessionPath(sessionId))),
  );
  const tree = [root];

  // Grows while it's read, so this also finds the subagents of subagents.
  for (const { id } of tree) {
    const path = `/api/session?parentID=${encodeURIComponent(id)}&limit=1000`;

    tree.push(...childrenResponse.parse(JSON.parse(await request("get", path))).data);
  }

  return tree;
}

// Includes the jobs of subagents.
async function runningJobs(sessionId: string): Promise<string[]> {
  const path = `/api/experimental/job?sessionID=${encodeURIComponent(sessionId)}&descendants=true&status=running`;

  return jobsResponse.parse(JSON.parse(await request("get", path))).data.map(({ id }) => id);
}

async function stopEverything(sessionId: string): Promise<void> {
  const deadline = Date.now() + STOP_TIMEOUT_MS;
  let wasIdle = false;

  while (Date.now() < deadline) {
    // Jobs go first, because one that finishes starts another turn. A quiet cancel doesn't.
    const jobs = await runningJobs(sessionId);

    for (const id of jobs) {
      await request("post", `/api/experimental/job/${encodeURIComponent(id)}/cancel?quiet=true`);
    }

    const busy = (await readTree(sessionId)).filter(isBusy);

    for (const { id } of busy) {
      await request("post", `${sessionPath(id)}/interrupt`);
    }

    const isIdle = jobs.length === 0 && busy.length === 0;

    if (isIdle && wasIdle) {
      return;
    }

    wasIdle = isIdle;
    await sleep(STOP_POLL_MS);
  }

  throw new Error("it was still running");
}

// Stops a session's turn, subagents, and background commands. They run in the background service, so
// they would keep going after the tab closes. One that ends can wake the session again, so this
// repeats until everything stays idle.
export async function stopOpenCodeSession(sessionId: string): Promise<void> {
  try {
    // Also drops work that's queued in an idle session.
    await request("post", `${sessionPath(sessionId)}/interrupt`);
  } catch (error) {
    // Only here does a 404 mean that the session is gone. Later it can be about a subagent.
    if (isMissing(error)) {
      return;
    }

    throw stopError(error);
  }

  try {
    await stopEverything(sessionId);
  } catch (error) {
    throw stopError(error);
  }
}

function stopError(error: unknown): Error {
  return new Error(`stopping the job's OpenCode turn failed: ${errorDetail(error)}`, {
    cause: error,
  });
}

// OpenCode keeps conversations in a database, so the agent taking over gets an export. It's in the
// worktree's git data, where it can't be committed and goes away with the worktree.
export async function exportOpenCodeSession(
  sessionId: string,
  worktreePath: string,
): Promise<string> {
  const { gitDir } = await gitDirs(worktreePath);
  const path = join(gitDir, "openmill-opencode-transcript.json");
  const file = await open(path, "w", 0o600);

  try {
    // Written straight to the file, because a long conversation doesn't fit exec's output limit.
    const child = spawn("opencode", ["session", "export", sessionId], {
      cwd: worktreePath,
      stdio: ["ignore", file.fd, "ignore"],
      timeout: EXPORT_TIMEOUT_MS,
    });
    const [code, signal] = (await once(child, "close")) as [number | null, string | null];

    if (code !== 0) {
      throw new Error(`opencode session export ended with ${signal ?? `exit code ${code}`}`);
    }
  } finally {
    await file.close();
  }

  return path;
}
