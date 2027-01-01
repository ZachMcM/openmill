import { spawn } from "node:child_process";
import { once } from "node:events";
import { realpath } from "node:fs/promises";
import { createInterface } from "node:readline";
import { z } from "zod";

const LOOKUP_TIMEOUT_MS = 10_000;
const LIST_ID = 2;

const responseSchema = z.object({
  id: z.literal(LIST_ID),
  result: z.object({ data: z.array(z.object({ id: z.string(), cwd: z.string() })) }),
});

const failureSchema = z.object({
  id: z.number(),
  error: z.object({ message: z.string() }),
});

// Codex can't be given a session ID at launch, so it is looked up by the job's own worktree.
// `codex resume --last` would do that too, but silently starts over when there is no session.
export async function findCodexSession(worktreePath: string): Promise<string | undefined> {
  const cwd = await realpath(worktreePath);
  const child = spawn("codex", ["app-server"], {
    cwd,
    signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
    stdio: ["pipe", "pipe", "ignore"],
  });
  const closed = once(child, "close");

  closed.catch(() => {});
  child.stdin.on("error", () => {});

  for (const request of [
    {
      id: 1,
      method: "initialize",
      params: { clientInfo: { name: "openmill", version: "0" } },
    },
    { method: "initialized" },
    { id: LIST_ID, method: "thread/list", params: { cwd, limit: 1, sortKey: "updated_at" } },
  ]) {
    child.stdin.write(`${JSON.stringify(request)}\n`);
  }

  try {
    for await (const line of createInterface({ input: child.stdout })) {
      const message: unknown = JSON.parse(line);
      const failure = failureSchema.safeParse(message);

      if (failure.success) {
        throw new Error(failure.data.error.message);
      }

      const response = responseSchema.safeParse(message);

      if (response.success) {
        return response.data.result.data.find((session) => session.cwd === cwd)?.id;
      }
    }

    await closed;

    throw new Error("codex app-server exited without answering");
  } catch (error) {
    const { code, message } = error as NodeJS.ErrnoException;
    const detail =
      code === "ENOENT"
        ? "the openmill worker can't find codex. If it's installed, run openmill worker stop and requeue the job"
        : message;

    throw new Error(`looking up the job's Codex session failed: ${detail}`, { cause: error });
  } finally {
    child.stdin.end();
  }
}
