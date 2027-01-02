import {
  RUNNER_LABELS,
  type ExecutionSettings,
  type RecordedRunner,
  type SessionAttachTarget,
} from "@openmill/core";
import type { WorktreeOwner } from "../sys/git.ts";

export interface SessionState {
  threadId: string;
  // Only idle has to last before it ends a turn. done and error end it at once.
  status: "running" | "done" | "idle" | "error";
  // When the status changed. It's compared with times saved in the database, so an unchanged status
  // must keep its time when openmill restarts, even if the runner has to record when it first saw it.
  statusUpdatedAt: Date | null;
  // Without timestamps, report the current or latest turn in observation order.
  // Once a new turn is visible, never report an earlier turn again.
  turnId?: string | null;
  pendingRequestCount: number;
  pendingRequestReason?: string;
  pendingBackgroundTasks: number;
  error: string | null;
}

export interface WorktreeSetup {
  // The repo's worktree_setup command, which only ever comes from the user's own config.
  worktreeSetup?: string;
  // Called after the command succeeds, before the session opens.
  onWorktreeSetup?: () => void | Promise<void>;
}

export interface StartSessionInput extends WorktreeSetup {
  // Present when openmill prepares the checkout.
  gitDir?: string;
  gitCommonDir?: string;
  repoPath: string;
  message: string;
  jobId: string;
  // The name to open under once the job has a PR.
  prLabel: string | null;
  callerSessionId: string | null;
  baseBranch: string;
  branchName: string;
  worktreePath: string;
  owner: WorktreeOwner;
  interactive: boolean;
  existingBranch: boolean;
  // On takeover, reuse an existing checkout in place, even for runner-managed worktrees.
  // Fail before starting work if the runner cannot adopt it without losing unfinished work.
  takeover: boolean;
  isCurrent: () => boolean;
  // Called before the session opens. Null means the agent picks its own conversation ID.
  onAgentSession: (agentSessionId: string | null) => void | Promise<void>;
  agent?: string;
  model?: string;
  effort?: string;
}

export interface FindSessionInput {
  repoPath: string;
  worktreePath: string;
  jobId: string;
  prLabel: string | null;
  callerSessionId: string | null;
  // Sessions that already belong to a job, which must never be returned.
  ownedThreadIds: ReadonlySet<string>;
}

// Everything a runner needs to reach a job's session, or to reopen it if it's gone.
export interface SessionRef {
  threadId: string;
  repoPath: string;
  worktreePath: string;
  branchName: string;
  owner: WorktreeOwner;
  jobId: string;
  prLabel: string | null;
  agent: string | null;
  model: string | null;
  effort: string | null;
  agentSessionId: string | null;
  callerSessionId: string | null;
}

export interface AttachInput extends SessionRef {
  threadLink: string | null;
  sessionLabel: string | null;
}

export type TranscriptQuery = Pick<SessionRef, "agent" | "agentSessionId" | "worktreePath">;

export interface ReopenInput extends SessionRef, WorktreeSetup {
  // Turns false when the job no longer wants its session, which a slow reopen must respect.
  isCurrent: () => boolean;
}

export interface SendInput extends ReopenInput {
  message: string;
  // The run's full prompt, for starting over when the conversation can't be found. It equals
  // message unless message only continues earlier work, and is null when the job has no target.
  prompt: string | null;
}

// Timestamp-free runners must return the delivered turn's ID from start, findSession
// and send. A missing ID cannot distinguish a new delivery from the previous idle turn.
interface SessionMetadata {
  sessionLabel?: string | null;
  turnId?: string | null;
  worktreePath?: string | null;
  threadLink?: string | null;
}

export interface StartedSession extends SessionMetadata {
  threadId: string;
}

export interface SessionReplacement extends SessionMetadata {
  threadId?: string;
  // Null means the new conversation's ID isn't known yet, so the old one must be forgotten.
  agentSessionId?: string | null;
}

export type Readiness = { ok: true } | { ok: false; reason: string };

// Codex reports idle for a moment before it starts a prompt.
const IDLE_SETTLE_MS = 15_000;

// "gone" needs positive evidence that the session no longer exists. A failed lookup throws.
export type SessionLookup = SessionState | "gone";

export interface WatchListener {
  isTracked(threadId: string): boolean;
  // Says only that something changed. The watcher reads the current status itself.
  onChange(): void;
  onConnection(connected: boolean): void;
  log(message: string): void;
}

export interface Runner {
  // Returns what's wrong with a new job's resolved settings, if anything.
  validateSettings(settings: ExecutionSettings): string | undefined;
  // With an agent, also checks that the runner can use it.
  ready(agent?: string | null): Promise<Readiness>;
  callerSessionId?(blockId: string | undefined): Promise<string | null>;
  // Resolves to the new session, or undefined when isCurrent turns false before it starts.
  start(input: StartSessionInput): Promise<StartedSession | undefined>;
  // Finds a session that start created but openmill stopped before saving. Throws
  // when it can't tell whether there is one.
  findSession?(input: FindSessionInput): Promise<StartedSession | undefined>;
  // Resolves to undefined when isCurrent turns false before the message is delivered.
  send(input: SendInput): Promise<SessionReplacement | undefined>;
  // Reopens a closed session without starting a new turn, so the user can reply.
  // Resolves to undefined when isCurrent turns false before the tab opens.
  reopen?(input: ReopenInput): Promise<SessionReplacement | undefined>;
  // Returns a human-readable location label for an existing session, or null if unavailable.
  describeSession?(threadId: string): Promise<string | null>;
  // Says how the user can open the session, or null to use the job's saved link or label.
  // Must not change anything, and throws if the session is known to be closed.
  attachTarget?(session: AttachInput): Promise<SessionAttachTarget | null>;
  // Brings a session that is already open to the front. Returns false if it's gone.
  focus?(threadId: string): Promise<boolean>;
  // Finds the file an agent saved a job's conversation in, for another agent to read.
  findTranscript?(session: TranscriptQuery): Promise<string | undefined>;
  show(threadId: string): Promise<SessionLookup>;
  rename?(threadId: string, name: string): Promise<string | null | void>;
  interrupt?(target: { threadId: string; agent: string | null }): Promise<void>;
  // Stop active work and release UI resources. Conversation history may be retained.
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

// Has no entry for a recorded runner that openmill no longer supports.
export type Runners = Partial<Record<RecordedRunner, Runner>>;

export function unavailableRunnerReason(runner: RecordedRunner): string {
  return `the ${RUNNER_LABELS[runner]} runner isn't available`;
}

export function runnerFor(runners: Runners, { runner }: { runner: RecordedRunner }): Runner {
  const found = runners[runner];

  if (!found) {
    throw new Error(unavailableRunnerReason(runner));
  }

  return found;
}

export function liveSession(lookup: SessionLookup | undefined): SessionState | undefined {
  return lookup === "gone" ? undefined : lookup;
}

export function idleSettlesAt({ status, statusUpdatedAt }: SessionState): number | undefined {
  return status === "idle" && statusUpdatedAt
    ? statusUpdatedAt.getTime() + IDLE_SETTLE_MS
    : undefined;
}

export function justWentIdle(session: SessionState, now: number): boolean {
  return now < (idleSettlesAt(session) ?? -Infinity);
}
