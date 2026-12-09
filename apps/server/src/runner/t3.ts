import { homedir } from "node:os";
import { exec, type ExecOptions } from "../exec.ts";
import type { Runner, StartThreadInput, StartThreadResult, ThreadState } from "./types.ts";

export type Exec = (
  command: string,
  args: string[],
  cwd: string,
  options?: ExecOptions,
) => Promise<string>;

const EFFORT_OPTION_KEYS: Record<string, string> = {
  codex: "reasoningEffort",
  antigravity: "thought_level",
};

export function effortOptionKey(provider: string): string {
  return EFFORT_OPTION_KEYS[provider] ?? "effort";
}

export function startArgs(input: StartThreadInput): string[] {
  const { provider, model, effort } = input;
  const args = [
    "thread",
    "start",
    input.repoPath,
    "-",
    "--title",
    input.title,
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
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Raw) : {};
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
    .find((pr) => text(pr.url) && String(pr.state ?? "open").toLowerCase() === "open");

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

export function parseStart(value: unknown): Omit<StartThreadResult, "threadId"> & {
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

export function createT3Runner(run: Exec = exec): Runner {
  const t3 = (args: string[], cwd = homedir(), input?: string) =>
    run("t3", args, cwd, input === undefined ? undefined : { input });

  const runner: Runner = {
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
      const started = parseStart(json(await t3(startArgs(input), input.repoPath, input.message)));

      if (!started.threadId) {
        throw new Error("t3 thread start printed no thread id");
      }

      const { threadId } = started;

      if (started.link && started.worktreePath) {
        return { ...started, threadId };
      }

      const thread = await runner.show(threadId).catch(() => undefined);

      return {
        threadId,
        link: started.link ?? thread?.link ?? null,
        runId: started.runId ?? thread?.activeRunId ?? null,
        worktreePath: started.worktreePath ?? thread?.worktreePath ?? null,
      };
    },

    async send(threadId, message) {
      const payload = record(
        json(await t3(["thread", "send", threadId, "-", "--json"], homedir(), message)),
      );

      return { runId: text(payload.runId) ?? text(record(payload.thread).activeRunId) };
    },

    async list(repoPath) {
      const payload = json(await t3(["thread", "list", "--project", repoPath, "--json"], repoPath));

      return (Array.isArray(payload) ? payload : []).flatMap((thread) => parseThread(thread) ?? []);
    },

    async show(threadId) {
      const payload = record(
        json(await t3(["thread", "show", threadId, "--messages", "0", "--json"])),
      );

      return parseThread(payload.thread, payload.error);
    },

    async open(link) {
      await run(process.platform === "darwin" ? "open" : "xdg-open", [link], homedir());
    },
  };

  return runner;
}
