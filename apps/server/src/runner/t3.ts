import { homedir } from "node:os";
import { isRecord, RUNNER_LABELS, type ExecutionSettings } from "@openmill/core";
import { ApiError } from "../http/validate.ts";
import { exec, type ExecOptions } from "../sys/exec.ts";
import { prepareBranchForNewThread, withRepoLock } from "../sys/git.ts";
import type { Runner, StartThreadInput, StartThreadResult, ThreadState } from "./types.ts";

export type Exec = (
  command: string,
  args: string[],
  cwd: string,
  options?: ExecOptions,
) => Promise<string>;

// T3 Code's own instance IDs for the agents it names differently.
const PROVIDER_IDS = new Map([
  ["claude", "claudeAgent"],
  ["agy", "antigravity"],
]);

// Any other name is already a provider instance ID.
function providerId(agent: string): string {
  return PROVIDER_IDS.get(agent) ?? agent;
}

const EFFORT_OPTION_KEYS: Record<string, string> = {
  codex: "reasoningEffort",
  antigravity: "thought_level",
};

export function effortOptionKey(provider: string): string {
  return EFFORT_OPTION_KEYS[provider] ?? "effort";
}

// The t3 CLI can't rename a thread, but T3 Code gives its agents a tool that can.
const RENAME_NOTE =
  "Thread name: once this branch has a PR, name this thread `#<number> <title>`, using the PR's number and its title as written. Do it right after you open the draft PR, or first thing if the PR is already open. Call the `t3_thread_update` tool with `action: 'rename'` and the name as `title`, and leave out `threadId`. If you don't have that tool, skip this.";

export function validateT3Settings({
  agent,
  model,
  effort,
}: ExecutionSettings): string | undefined {
  if (agent !== null && model === null) {
    return `T3 Code needs a model to use the agent "${agent}"; pass --model <name>, or --agent default to use the T3 Code project's defaults`;
  }

  if (effort !== null && agent === null) {
    return `T3 Code needs an agent and a model to use the effort "${effort}"; pass --agent <name> and --model <name>, or --effort default to use the model's default`;
  }

  return undefined;
}

type StartArgsInput = Omit<
  StartThreadInput,
  | "callerSessionId"
  | "worktreePath"
  | "interactive"
  | "existingBranch"
  | "isCurrent"
  | "onAgentSession"
>;

export function startArgs(input: StartArgsInput): string[] {
  const { agent, model, effort } = input;
  const provider = agent && providerId(agent);
  const args = [
    "thread",
    "start",
    input.repoPath,
    "-",
    "--title",
    input.prLabel ?? input.jobId,
    "--worktree",
    input.baseBranch,
    "--branch",
    input.branchName,
    "--json",
  ];

  if (provider && model) {
    args.push("--provider", provider);
  }

  if (model) {
    args.push("--model", model);
  }

  if (provider && model && effort) {
    args.push("--option", `${effortOptionKey(provider)}=${effort}`);
  }

  return args;
}

type Raw = Record<string, unknown>;

function record(value: unknown): Raw {
  return isRecord(value) ? value : {};
}

function text(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

function count(value: unknown): number {
  if (Array.isArray(value)) {
    return value.length;
  }

  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function errorText(value: unknown): string | null {
  return text(value) ?? text(record(value).message);
}

function pullRequestUrl(thread: Raw): string | null {
  const linked = text(record(thread.linkedPullRequest).url);
  const open = (Array.isArray(thread.pullRequests) ? thread.pullRequests : [])
    .map(record)
    .find(
      (pr) =>
        text(pr.url) &&
        pr.source !== "stack" &&
        String(pr.state ?? "open").toLowerCase() === "open",
    );

  return linked ?? text(open?.url);
}

export function parseThread(value: unknown, error: unknown = null): ThreadState | undefined {
  const thread = record(value);
  const threadId = text(thread.threadId) ?? text(thread.id);

  if (!threadId) {
    return undefined;
  }

  return {
    threadId,
    title: text(thread.title),
    link: text(thread.link),
    status: text(thread.status) ?? "unknown",
    activeRunId: text(thread.activeRunId),
    latestRunId: text(thread.latestRunId),
    pendingRequestCount: count(thread.pendingRequestCount),
    pendingBackgroundTasks: count(thread.pendingBackgroundTasks),
    branch: text(thread.branch),
    worktreePath: text(thread.worktreePath),
    linkedPullRequestUrl: pullRequestUrl(thread),
    error: errorText(thread.error) ?? errorText(error),
  };
}

function parseStart(value: unknown): Omit<StartThreadResult, "threadId"> & {
  threadId: string | null;
} {
  const payload = record(value);
  const thread = { ...payload, ...record(payload.thread) };

  return {
    threadId: text(thread.threadId) ?? text(thread.id),
    link: text(thread.link),
    runId: text(thread.runId) ?? text(thread.activeRunId) ?? text(thread.latestRunId),
    worktreePath: text(thread.worktreePath),
  };
}

function json(stdout: string): unknown {
  return JSON.parse(stdout) as unknown;
}

export function createT3Runner(worktreesDir: string, run: Exec = exec): Runner {
  const t3 = (args: string[], cwd = homedir(), input?: string) =>
    run("t3", args, cwd, input === undefined ? undefined : { input });

  const showThread = async (threadId: string): Promise<ThreadState | undefined> => {
    const payload = record(
      json(await t3(["thread", "show", threadId, "--messages", "0", "--json"])),
    );

    return parseThread(payload.thread, payload.error);
  };

  const listThreads = async (repoPath: string): Promise<unknown[]> => {
    const payload = json(await t3(["thread", "list", "--project", repoPath, "--json"], repoPath));

    return Array.isArray(payload) ? payload : [];
  };

  return {
    displayName: RUNNER_LABELS.t3,
    renameNote: RENAME_NOTE,
    validateSettings: validateT3Settings,

    async ready() {
      try {
        await t3(["--version"]);

        return { ok: true };
      } catch (error) {
        return {
          ok: false,
          reason: `t3 isn't installed or isn't responding: ${(error as Error).message}`,
        };
      }
    },

    async start(input) {
      if (input.existingBranch) {
        await withRepoLock(input.repoPath, () =>
          prepareBranchForNewThread(input.repoPath, input.branchName, worktreesDir),
        );

        if (!input.isCurrent()) {
          return undefined;
        }
      }

      const started = parseStart(json(await t3(startArgs(input), input.repoPath, input.message)));

      if (!started.threadId) {
        throw new Error("t3 thread start printed no thread id");
      }

      const { threadId } = started;

      if (started.link && started.worktreePath) {
        return { ...started, threadId };
      }

      const thread = await showThread(threadId).catch(() => undefined);

      return {
        threadId,
        link: started.link ?? thread?.link ?? null,
        runId: started.runId ?? thread?.activeRunId ?? null,
        worktreePath: started.worktreePath ?? thread?.worktreePath ?? null,
      };
    },

    async findSession({ repoPath, branchName, launchedAt, ownedThreadIds }) {
      for (const listed of (await listThreads(repoPath)).map(record)) {
        const threadId = parseThread(listed)?.threadId;

        // A subagent's thread can share its parent's branch.
        if (
          !threadId ||
          ownedThreadIds.has(threadId) ||
          text(listed.parentThreadId) ||
          Date.parse(String(listed.createdAt)) < launchedAt.getTime()
        ) {
          continue;
        }

        // The list leaves out each thread's branch.
        const thread = await showThread(threadId);

        if (thread?.branch === branchName) {
          return {
            threadId,
            link: thread.link,
            runId: thread.activeRunId ?? thread.latestRunId,
            worktreePath: thread.worktreePath,
          };
        }
      }

      return undefined;
    },

    async send({ threadId, message }) {
      const payload = record(
        json(await t3(["thread", "send", threadId, "-", "--json"], homedir(), message)),
      );

      return { runId: text(payload.runId) ?? text(record(payload.thread).activeRunId) };
    },

    async list(repoPath) {
      return (await listThreads(repoPath)).flatMap((thread) => parseThread(thread) ?? []);
    },

    show: showThread,

    async open({ jobId, threadId, link: savedLink }) {
      const link = savedLink ?? (await showThread(threadId))?.link;

      if (!link) {
        throw new ApiError(409, `${jobId} has no T3 Code thread yet`);
      }

      await run(process.platform === "darwin" ? "open" : "xdg-open", [link], homedir());

      return {};
    },
  };
}
