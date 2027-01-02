import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import type { AgentName } from "@openmill/core";
import { ApiError } from "../../http/errors.ts";
import {
  assertOwnsWorktree,
  gitDirs,
  restoreWorktree,
  samePath,
  withRepoLock,
} from "../../sys/git.ts";
import type {
  ReopenInput,
  Runner,
  SendInput,
  SessionReplacement,
  SessionState,
  StartedSession,
} from "../types.ts";
import { setUpWorktree } from "../worktree.ts";
import {
  checkAgentVersion,
  interruptKey,
  launchAgent,
  requireAgent,
  resumeAgent,
  validateRexSettings,
} from "./agents.ts";
import { findAntigravityConversation, isTrustedByAntigravity } from "./antigravity.ts";
import { createRex, isNotFound, requireRex } from "./cli.ts";
import { findCodexSession } from "./codex.ts";
import { watchEvents } from "./events.ts";
import { ownsStatus, parseCwd, parseOccupant, parseSession } from "./status.ts";
import { createTabs } from "./tabs.ts";
import { findTranscriptFile } from "./transcripts.ts";

// Rex may still be bringing an agent back after a restart.
const RESTORE_GRACE_MS = 30_000;

const RESTORE_POLL_MS = 1_000;

// How long an agent has to report its first status. It took under 3 seconds in tests.
const START_WAIT_MS = 15_000;
const START_POLL_MS = 250;

// Codex treats an Enter that closely follows typed text as part of a paste.
const SUBMIT_DELAY_MS = 500;

// Finds the conversation of an agent that can't be given a session ID at launch.
async function findConversation(
  agent: AgentName,
  worktreePath: string,
): Promise<string | undefined> {
  switch (agent) {
    case "codex":
      return findCodexSession(worktreePath);
    case "agy":
      return findAntigravityConversation(worktreePath);
    default:
      return undefined;
  }
}

// Trusting a repo in the agent covers its worktrees too.
async function trustedWorktree(
  agent: AgentName,
  repoPath: string,
  worktreePath: string,
): Promise<string | undefined> {
  return agent === "agy" && (await isTrustedByAntigravity(repoPath)) ? worktreePath : undefined;
}

export function createRexRunner(
  sessionFile: string,
  log: (message: string) => void = () => {},
  shutdown?: AbortSignal,
): Runner {
  const { call: rex, stream } = createRex(process.env.OPENMILL_REX_SERVER);
  const agentlessSince = new Map<string, number>();
  // Agents that passed the version check. A failed one is checked again on the next launch.
  const supported = new Set<AgentName>();
  const tabs = createTabs(rex, sessionFile);

  async function readBlock(blockId: string) {
    const [process, status] = await Promise.all([
      rex(["block", "call", "-b", blockId, "process"]),
      rex(["block", "call", "-b", blockId, "program_status"]),
    ]);

    const parsed: unknown = JSON.parse(process);

    return {
      occupant: parseOccupant(parsed),
      cwd: parseCwd(parsed),
      status: JSON.parse(status) as unknown,
    };
  }

  // Text typed into a block that lost its agent would run as shell commands.
  async function readAgent(blockId: string, name: string | null): Promise<SessionState> {
    const agent = requireAgent(name);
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

    return parseSession(blockId, status, occupant.pid);
  }

  async function closeTab(blockId: string): Promise<void> {
    await tabs.close(blockId);
    agentlessSince.delete(blockId);
  }

  async function inspect(blockId: string): Promise<SessionState | "gone" | "restoring"> {
    let block: Awaited<ReturnType<typeof readBlock>>;

    try {
      block = await readBlock(blockId);
    } catch (error) {
      if (isNotFound(error)) {
        agentlessSince.delete(blockId);

        return "gone";
      }

      throw error;
    }

    const { occupant, status } = block;

    if (occupant.kind === "agent") {
      agentlessSince.delete(blockId);

      return parseSession(blockId, status, occupant.pid);
    }

    if (occupant.kind === "exited") {
      agentlessSince.delete(blockId);

      return "gone";
    }

    const since = agentlessSince.get(blockId) ?? Date.now();

    agentlessSince.set(blockId, since);

    // A restored shell can run other programs first, such as commands in its startup files.
    if (Date.now() - since < RESTORE_GRACE_MS) {
      return "restoring";
    }

    if (occupant.kind === "other") {
      throw new Error(`the tab is running ${occupant.name ?? "nothing"} instead of an agent`);
    }

    return "gone";
  }

  // Returns false when the agent exited before it reported a status.
  async function hasStarted(blockId: string): Promise<boolean> {
    const deadline = Date.now() + START_WAIT_MS;

    while (Date.now() < deadline) {
      const found = await inspect(blockId).catch(() => undefined);

      if (found === "gone") {
        return false;
      }

      if (typeof found === "object" && found.statusUpdatedAt) {
        return true;
      }

      await sleep(START_POLL_MS);
    }

    return true;
  }

  // Gives Rex time to bring the agent back by itself, since reopening too early would put two
  // agents in one worktree.
  async function isGone({
    threadId,
    isCurrent,
  }: Pick<SendInput, "threadId" | "isCurrent">): Promise<boolean> {
    let found = await inspect(threadId);

    if (found !== "restoring") {
      return found === "gone";
    }

    while (found === "restoring" && isCurrent()) {
      await sleep(RESTORE_POLL_MS);
      found = await inspect(threadId);
    }

    if (typeof found === "string") {
      return found === "gone";
    }

    return !(await hasStarted(threadId));
  }

  // Resolves to undefined when isCurrent turns false first.
  async function resume(
    session: ReopenInput,
    command: string[],
  ): Promise<StartedSession | "exited" | undefined> {
    const opened = await tabs.open(session, command);

    if (!opened) {
      return undefined;
    }

    const started = await hasStarted(opened.blockId);

    if (started && session.isCurrent()) {
      return { threadId: opened.blockId, sessionLabel: opened.sessionLabel };
    }

    await closeTab(opened.blockId);

    return started ? undefined : "exited";
  }

  // Resolves to undefined when isCurrent turns false first.
  async function reopen(
    session: ReopenInput & Partial<Pick<SendInput, "message" | "prompt">>,
  ): Promise<SessionReplacement | undefined> {
    const { threadId, repoPath, worktreePath, branchName, jobId, message, prompt } = session;
    const agent = requireAgent(session.agent);
    const dirs = await withRepoLock(repoPath, async () => {
      if (!session.isCurrent()) {
        return undefined;
      }

      await closeTab(threadId);
      await restoreWorktree(repoPath, worktreePath, branchName, session.owner);

      return gitDirs(worktreePath);
    });

    if (!dirs || !(await setUpWorktree(session, dirs.gitDir, { log, shutdown }))) {
      return undefined;
    }

    const options = {
      ...dirs,
      trustedPath: await trustedWorktree(agent, repoPath, worktreePath),
      model: session.model,
      effort: session.effort,
    };
    const sessionId = session.agentSessionId ?? (await findConversation(agent, worktreePath));

    if (sessionId) {
      const command = resumeAgent(agent, { ...options, sessionId, message });
      const resumed = await resume(session, command);

      if (resumed !== "exited") {
        return resumed && { ...resumed, agentSessionId: sessionId };
      }
    }

    if (message === undefined) {
      throw new ApiError(
        409,
        `the Rex tab of ${jobId} is closed and its ${agent} conversation can't be found; add its target again with --id ${jobId} --force to start over`,
      );
    }

    log(`the ${agent} conversation of ${jobId} can't be found, so it starts a new one`);

    const { command, agentSessionId } = launchAgent(agent, {
      ...options,
      prompt: prompt && prompt !== message ? `${prompt}\n\n${message}` : message,
      sessionId: randomUUID(),
    });
    const opened = await tabs.open(session, command);

    return opened
      ? {
          threadId: opened.blockId,
          sessionLabel: opened.sessionLabel,
          agentSessionId: agentSessionId ?? null,
        }
      : undefined;
  }

  async function describeBlock(blockId: string): Promise<StartedSession> {
    return {
      threadId: blockId,
      sessionLabel: await tabs.describeTab(blockId).catch(() => null),
    };
  }

  return {
    callerSessionId: tabs.callerSessionId,
    validateSettings: validateRexSettings,

    async ready(name) {
      try {
        await requireRex();

        if (name !== undefined) {
          const agent = requireAgent(name);

          if (!supported.has(agent)) {
            await checkAgentVersion(agent);
            supported.add(agent);
          }
        }

        return { ok: true };
      } catch (error) {
        return { ok: false, reason: (error as Error).message };
      }
    },

    async start(input) {
      const agent = requireAgent(input.agent);
      const { repoPath, worktreePath, gitDir, gitCommonDir } = input;

      if (!gitDir || !gitCommonDir) {
        throw new Error("Rex needs a prepared worktree");
      }

      const { command, agentSessionId } = launchAgent(agent, {
        gitDir,
        gitCommonDir,
        trustedPath: await trustedWorktree(agent, repoPath, worktreePath),
        prompt: input.message,
        sessionId: randomUUID(),
        model: input.model,
        effort: input.effort,
      });

      await input.onAgentSession(agentSessionId ?? null);

      const opened = await tabs.open(input, command);

      return opened && { threadId: opened.blockId, sessionLabel: opened.sessionLabel };
    },

    async findSession({ worktreePath, ownedThreadIds, ...tab }) {
      let restoring: string | undefined;

      for (const blockId of await tabs.find(tab)) {
        if (ownedThreadIds.has(blockId)) {
          continue;
        }

        const found = await inspect(blockId);

        if (found === "gone") {
          continue;
        }

        const { cwd } = await readBlock(blockId);

        // Another repo with the same folder name can have a job with the same ID.
        if (cwd !== undefined && !samePath(cwd, worktreePath)) {
          continue;
        }

        if (found !== "restoring") {
          return describeBlock(blockId);
        }

        restoring ??= blockId;
      }

      return restoring ? describeBlock(restoring) : undefined;
    },

    async send(session) {
      const { threadId, message, agent, isCurrent } = session;

      // The job's tab can outlive its worktree, and another job can have the path by now.
      await assertOwnsWorktree(session.worktreePath, session.owner);

      if (await isGone(session)) {
        return reopen(session);
      }

      if (!isCurrent()) {
        return undefined;
      }

      const { pendingRequestCount } = await readAgent(threadId, agent);

      // Enter would accept whatever the agent is asking permission for.
      if (pendingRequestCount > 0) {
        throw new Error(`${agent} is waiting for an answer in the job's Rex tab`);
      }

      // A carriage return would submit early, and the trailing newline closes a completion menu that
      // would otherwise take the Enter.
      const input = `${message.trimEnd().replaceAll(/\r\n?/g, "\n")}\n`;

      await rex(["send", "-b", threadId], { input });
      await sleep(SUBMIT_DELAY_MS);
      await rex(["send-key", "-b", threadId, "enter"]);

      return {};
    },

    async reopen(session) {
      if (!(await isGone(session))) {
        return session.isCurrent() ? {} : undefined;
      }

      return reopen(session);
    },

    describeSession(threadId) {
      return tabs.describeTab(threadId).catch(() => null);
    },

    async attachTarget({ threadId, jobId, sessionLabel }) {
      const label = await tabs.describeTab(threadId).catch((error: unknown) => {
        if (isNotFound(error)) {
          throw new ApiError(409, `the Rex tab of ${jobId} is closed`);
        }

        return sessionLabel;
      });

      return label ? { kind: "label", label } : null;
    },

    focus: tabs.focus,

    async findTranscript({ agent: name, agentSessionId, worktreePath }) {
      const agent = requireAgent(name);
      const sessionId = agentSessionId ?? (await findConversation(agent, worktreePath));

      return sessionId ? findTranscriptFile(agent, sessionId) : undefined;
    },

    async show(threadId) {
      const found = await inspect(threadId);

      if (found === "restoring") {
        throw new Error("no agent is in the tab; Rex may still be bringing it back");
      }

      return found;
    },

    rename: tabs.rename,

    async interrupt({ threadId, agent: name }) {
      const agent = requireAgent(name);
      const { pendingRequestCount } = await readAgent(threadId, agent);

      // Dismissing Pi's trust prompt starts the job's prompt, so only closing the tab stops it.
      if (agent === "pi" && pendingRequestCount > 0) {
        await closeTab(threadId);

        return;
      }

      await rex(["send-key", "-b", threadId, interruptKey(agent)]);
    },

    close: closeTab,

    async exitReason({ threadId, agent, jobId }) {
      const { occupant } = await readBlock(threadId);

      return occupant.kind === "exited" && occupant.notFound
        ? `Rex couldn't find ${agent}. Install it so that a new login shell can run it, then run openmill requeue ${jobId}`
        : undefined;
    },

    watch(listener) {
      return watchEvents(stream, listener);
    },
  };
}
