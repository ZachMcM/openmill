import type { ExecutionSettings, RecordedRunner } from "@openmill/core";

export interface ThreadState {
  threadId: string;
  title: string | null;
  link: string | null;
  // Rex reports running, done, idle or error. T3 Code reports its own values.
  status: string;
  // When the status changed. Undefined means the runner doesn't report times, and null means it
  // does but the agent hasn't reported a status yet, which never settles a run.
  statusUpdatedAt?: Date | null;
  activeRunId: string | null;
  latestRunId: string | null;
  pendingRequestCount: number;
  pendingRequestReason?: string;
  // Set while a sign-in request is too new to count as pending. The agent isn't working on a turn.
  signingIn?: boolean;
  pendingBackgroundTasks: number;
  branch: string | null;
  worktreePath: string | null;
  linkedPullRequestUrl: string | null;
  error: string | null;
}

// For a runner that creates the worktree itself. T3 Code has its own setup scripts.
export interface WorktreeSetup {
  // The repo's rex_worktree_setup command, which only ever comes from the user's own config.
  worktreeSetup?: string;
  // Called after the command succeeds, before the session opens.
  onWorktreeSetup?: () => void;
}

export interface StartThreadInput extends WorktreeSetup {
  repoPath: string;
  message: string;
  jobId: string;
  // The name to open under once the job has a PR.
  prLabel: string | null;
  callerSessionId: string | null;
  baseBranch: string;
  branchName: string;
  worktreePath: string;
  interactive: boolean;
  existingBranch: boolean;
  isCurrent: () => boolean;
  // Called before the session opens. Null means the agent picks its own conversation ID.
  onAgentSession: (agentSessionId: string | null) => void;
  agent?: string;
  model?: string;
  effort?: string;
}

export interface StartThreadResult {
  threadId: string;
  link: string | null;
  runId: string | null;
  worktreePath: string | null;
}

export interface FindSessionInput {
  repoPath: string;
  worktreePath: string;
  branchName: string;
  jobId: string;
  prLabel: string | null;
  callerSessionId: string | null;
  // The session can't be older than this.
  launchedAt: Date;
  // Sessions that already belong to a job, which must never be returned.
  ownedThreadIds: ReadonlySet<string>;
}

// Everything a runner needs to reach a job's session, or to reopen it if it's gone.
export interface SessionRef {
  threadId: string;
  link: string | null;
  repoPath: string;
  worktreePath: string;
  branchName: string;
  jobId: string;
  prLabel: string | null;
  agent: string | null;
  model: string | null;
  effort: string | null;
  agentSessionId: string | null;
  callerSessionId: string | null;
}

export interface OpenInput extends SessionRef, WorktreeSetup {
  // Turns false when the job no longer wants its session, which a slow reopen must respect.
  isCurrent: () => boolean;
}

export interface SendInput extends OpenInput {
  message: string;
  // The run's full prompt, for starting over when the conversation can't be found. It equals
  // message unless message only continues earlier work, and is null when the job has no target.
  prompt: string | null;
}

export interface SessionReplacement {
  threadId?: string;
  // Null means the new conversation's ID isn't known yet, so the old one must be forgotten.
  agentSessionId?: string | null;
}

export interface OpenedSession extends SessionReplacement {
  // Where to find the session, for a runner that may not bring it into view.
  hint?: string;
}

export interface SendResult extends SessionReplacement {
  runId: string | null;
}

export type Readiness = { ok: true } | { ok: false; reason: string };

// Codex reports idle for a moment before it starts a prompt.
const IDLE_SETTLE_MS = 15_000;

// "gone" needs positive evidence that the session no longer exists. A failed lookup throws.
export type ThreadLookup = ThreadState | "gone" | undefined;

export interface WatchListener {
  isTracked(threadId: string): boolean;
  // Says only that something changed. The watcher reads the current status itself.
  onChange(): void;
  onConnection(connected: boolean): void;
  log(message: string): void;
}

export interface Runner {
  displayName: string;
  // Returns what's wrong with a new job's resolved settings, if anything.
  validateSettings(settings: ExecutionSettings): string | undefined;
  // With an agent, also checks that the runner can use it.
  ready(agent?: string | null): Promise<Readiness>;
  callerSessionId?(blockId: string | undefined): Promise<string | null>;
  // Resolves to undefined when isCurrent turns false before the thread starts.
  start(input: StartThreadInput): Promise<StartThreadResult | undefined>;
  // Finds a session that start created but openmill stopped before saving. Throws when it can't
  // tell whether there is one.
  findSession?(input: FindSessionInput): Promise<StartThreadResult | undefined>;
  // Resolves to undefined when isCurrent turns false before the message is delivered.
  send(input: SendInput): Promise<SendResult | undefined>;
  list(repoPath: string): Promise<ThreadState[]>;
  show(threadId: string): Promise<ThreadLookup>;
  open(input: OpenInput): Promise<OpenedSession>;
  rename?(threadId: string, name: string): Promise<void>;
  // For a runner without rename. Goes into the prompt so the agent names its own thread.
  renameNote?: string;
  interrupt?(target: { threadId: string; agent: string | null }): Promise<void>;
  close?(threadId: string): Promise<void>;
  // Explains why a gone session's agent exited, when the runner can tell.
  exitReason?(target: {
    threadId: string;
    agent: string | null;
    jobId: string;
  }): Promise<string | undefined>;
  // Returns a function that stops watching. The listener isn't called after that.
  watch?(listener: WatchListener): () => void;
}

export type Runners = Partial<Record<RecordedRunner, Runner>>;

export function unavailableRunnerReason(runner: RecordedRunner): string {
  return `the ${runner} runner isn't available`;
}

export function runnerFor(runners: Runners, { runner }: { runner: RecordedRunner }): Runner {
  const found = runners[runner];

  if (!found) {
    throw new Error(unavailableRunnerReason(runner));
  }

  return found;
}

export function runnerLabel(runners: Runners, { runner }: { runner: RecordedRunner }): string {
  return runners[runner]?.displayName ?? runner;
}

export function liveThread(lookup: ThreadLookup): ThreadState | undefined {
  return lookup === "gone" ? undefined : lookup;
}

export function idleSettlesAt({ status, statusUpdatedAt }: ThreadState): number | undefined {
  return status === "idle" && statusUpdatedAt
    ? statusUpdatedAt.getTime() + IDLE_SETTLE_MS
    : undefined;
}

export function justWentIdle(thread: ThreadState, now: number): boolean {
  return now < (idleSettlesAt(thread) ?? -Infinity);
}
