import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { RUNNER_LABELS } from "@openmill/core";
import { z } from "zod";
import { ApiError } from "../../http/validate.ts";
import { errorDetail, exec } from "../../sys/exec.ts";
import { gitDirs, openNewBranch, openPublishedBranch, withRepoLock } from "../../sys/git.ts";
import type { Runner, StartThreadInput, ThreadState } from "../types.ts";
import { launchAgent, requireAgent } from "./agents.ts";
import { createRex, isNotFound, requireRex, type RexCallOptions } from "./cli.ts";
import { watchEvents } from "./events.ts";
import { ownsStatus, parseOccupant, parseThread } from "./status.ts";

const SESSION_LABEL = "openmill";
const APP_BUNDLE_ID = "com.superlogical.rex";

// Rex may still be bringing an agent back after a restart.
const SHELL_GRACE_MS = 30_000;

// Codex treats an Enter that closely follows typed text as part of a paste.
const SUBMIT_DELAY_MS = 500;

const WINDOW_LIMIT = /maximum of (\d+) windows/;

const sessionsSchema = z.object({
  sessions: z.array(z.object({ session_id: z.string(), label: z.string().nullish() })),
});

const windowsSchema = z.object({
  windows: z.array(z.object({ window_id: z.string(), label: z.string().nullish() })),
});

const blockSchema = z.object({
  session_id: z.string(),
  block: z.object({ window_id: z.string() }),
});

const newSessionSchema = z.object({
  session_id: z.string(),
  initial_windows: z.tuple([z.object({ block_ids: z.tuple([z.string()]) })]),
});

const newWindowSchema = z.object({ block_ids: z.tuple([z.string()]) });

export function createRexRunner(sessionFile: string): Runner {
  const { call: rex, stream } = createRex(process.env.OPENMILL_REX_SERVER);
  const shellSince = new Map<string, number>();
  let opening: Promise<unknown> = Promise.resolve();

  async function rexJson<T>(
    schema: z.ZodType<T>,
    args: string[],
    options?: RexCallOptions,
  ): Promise<T> {
    return schema.parse(JSON.parse(await rex(args, options)));
  }

  async function readBlock(blockId: string) {
    const [process, status] = await Promise.all([
      rex(["block", "call", "-b", blockId, "process"]),
      rex(["block", "call", "-b", blockId, "program_status"]),
    ]);

    return { occupant: parseOccupant(JSON.parse(process)), status: JSON.parse(status) as unknown };
  }

  // Text typed into a block that lost its agent would run as shell commands.
  async function readAgent(blockId: string, provider: string | null): Promise<ThreadState> {
    const agent = requireAgent(provider);
    const { occupant, status } = await readBlock(blockId).catch((error: unknown) => {
      throw isNotFound(error) ? new Error("the job's Rex tab is closed", { cause: error }) : error;
    });

    if (
      occupant.kind !== "agent" ||
      occupant.agent !== agent ||
      !ownsStatus(status, occupant.pid)
    ) {
      throw new Error(`${agent} isn't running in the job's Rex tab`);
    }

    return parseThread(blockId, status, occupant.pid);
  }

  async function closeBlock(blockId: string): Promise<void> {
    await rex(["block", "close", blockId]).catch((error: unknown) => {
      if (!isNotFound(error)) {
        throw error;
      }
    });
    shellSince.delete(blockId);
  }

  // Agents can rename the session they run in, so it is remembered by ID.
  async function findSession(): Promise<string | undefined> {
    const { sessions } = await rexJson(sessionsSchema, ["ls", "--json"], { startServer: true });
    const stored = (await readFile(sessionFile, "utf8").catch(() => "")).trim();
    const found =
      sessions.find((session) => session.session_id === stored) ??
      sessions.find((session) => session.label === SESSION_LABEL);

    return found?.session_id;
  }

  async function openWindow(session: string, label: string, terminal: string[]): Promise<string> {
    const args = ["window", "new", "-s", session, label, "--focus=false", ...terminal];
    const created = await rexJson(newWindowSchema, args).catch((error: unknown) => {
      const limit = WINDOW_LIMIT.exec(errorDetail(error))?.[1];

      throw limit
        ? new Error(
            `the ${SESSION_LABEL} Rex session is full at ${limit} windows; run \`openmill prune\` to close finished jobs`,
            { cause: error },
          )
        : error;
    });

    return created.block_ids[0];
  }

  async function openBlock(label: string, cwd: string, command: string[]): Promise<string> {
    const terminal = ["--cwd", cwd, "--json", "--", ...command];
    const session = await findSession();

    if (session) {
      await writeFile(sessionFile, session);

      return openWindow(session, label, terminal);
    }

    const created = await rexJson(newSessionSchema, [
      "new",
      SESSION_LABEL,
      "--window",
      label,
      ...terminal,
    ]);
    const [blockId] = created.initial_windows[0].block_ids;

    try {
      await writeFile(sessionFile, created.session_id);
    } catch (error) {
      await closeBlock(blockId);
      throw error;
    }

    return blockId;
  }

  // Jobs open one at a time so two can't both create the session.
  function whenIdle<T>(task: () => Promise<T>): Promise<T> {
    const next = opening.catch(() => {}).then(task);

    opening = next;

    return next;
  }

  async function describeTab(blockId: string): Promise<string> {
    const { session_id: sessionId, block } = await rexJson(blockSchema, [
      "block",
      "inspect",
      blockId,
      "--json",
    ]);
    const [{ sessions }, { windows }] = await Promise.all([
      rexJson(sessionsSchema, ["ls", "--json"]),
      rexJson(windowsSchema, ["window", "ls", "-s", sessionId, "--json"]),
    ]);
    const session = sessions.find((entry) => entry.session_id === sessionId);
    const window = windows.find((entry) => entry.window_id === block.window_id);

    return `Rex session "${session?.label ?? sessionId}", tab "${window?.label ?? block.window_id}"`;
  }

  return {
    displayName: RUNNER_LABELS.rex,

    async ready() {
      try {
        await requireRex();

        return { ok: true };
      } catch (error) {
        return { ok: false, reason: (error as Error).message };
      }
    },

    async start(input) {
      const agent = requireAgent(input.provider);
      const { repoPath, worktreePath, isCurrent } = input;
      const dirs = await withRepoLock(repoPath, async () => {
        if (!isCurrent()) {
          return undefined;
        }

        await prepareWorktree(input);

        return gitDirs(worktreePath);
      });

      if (!dirs) {
        return undefined;
      }

      const { command, agentSessionId } = launchAgent(agent, {
        ...dirs,
        prompt: input.message,
        sessionId: randomUUID(),
        model: input.model,
        effort: input.effort,
      });

      return whenIdle(async () => {
        if (!isCurrent()) {
          return undefined;
        }

        const label = `${basename(repoPath)}/${input.title}`;
        const threadId = await openBlock(label, worktreePath, command);

        if (!isCurrent()) {
          await closeBlock(threadId);

          return undefined;
        }

        return { threadId, link: null, runId: null, worktreePath, agentSessionId };
      });
    },

    async send({ threadId, message, provider }) {
      const { pendingRequestCount } = await readAgent(threadId, provider);

      // Enter would accept whatever the agent is asking permission for.
      if (pendingRequestCount > 0) {
        throw new Error(`${provider} is waiting for an answer in the job's Rex tab`);
      }

      // A carriage return would submit early, and the trailing newline closes a completion menu that
      // would otherwise take the Enter.
      const input = `${message.trimEnd().replaceAll(/\r\n?/g, "\n")}\n`;

      await rex(["send", "-b", threadId], { input });
      await sleep(SUBMIT_DELAY_MS);
      await rex(["send-key", "-b", threadId, "enter"]);

      return { runId: null };
    },

    // Rex can't list blocks by repo, so the watcher reads each job's block with show.
    async list() {
      return [];
    },

    async show(threadId) {
      let block: Awaited<ReturnType<typeof readBlock>>;

      try {
        block = await readBlock(threadId);
      } catch (error) {
        if (isNotFound(error)) {
          shellSince.delete(threadId);

          return "gone";
        }

        throw error;
      }

      const { occupant, status } = block;

      if (occupant.kind === "shell") {
        const since = shellSince.get(threadId) ?? Date.now();

        shellSince.set(threadId, since);

        if (Date.now() - since >= SHELL_GRACE_MS) {
          return "gone";
        }

        throw new Error("the tab is at a shell prompt; Rex may still be bringing its agent back");
      }

      shellSince.delete(threadId);

      if (occupant.kind === "exited") {
        return "gone";
      }

      if (occupant.kind === "other") {
        throw new Error(`the tab is running ${occupant.name ?? "nothing"} instead of an agent`);
      }

      return parseThread(threadId, status, occupant.pid);
    },

    async open({ jobId, threadId }) {
      try {
        await rex(["focus", threadId]);
      } catch (error) {
        throw isNotFound(error) ? new ApiError(409, `the Rex tab of ${jobId} is closed`) : error;
      }

      const hint = await describeTab(threadId);

      if (process.platform === "darwin") {
        await exec("open", ["-b", APP_BUNDLE_ID], homedir()).catch(() => {});
      }

      return { hint };
    },

    async interrupt({ threadId, provider }) {
      await readAgent(threadId, provider);
      await rex(["send-key", "-b", threadId, "escape"]);
    },

    async close({ threadId }) {
      await closeBlock(threadId);
    },

    watch(listener) {
      return watchEvents(stream, listener);
    },
  };
}

function prepareWorktree({
  repoPath,
  worktreePath,
  branchName,
  baseBranch,
  existingBranch,
}: StartThreadInput): Promise<void> {
  return existingBranch
    ? openPublishedBranch(repoPath, worktreePath, branchName)
    : openNewBranch(repoPath, worktreePath, branchName, baseBranch);
}
