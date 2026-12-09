export interface ThreadState {
  threadId: string;
  title: string | null;
  link: string | null;
  status: string;
  activeRunId: string | null;
  latestRunId: string | null;
  pendingRequestCount: number;
  pendingBackgroundTasks: number;
  branch: string | null;
  worktreePath: string | null;
  linkedPullRequestUrl: string | null;
  error: string | null;
}

export interface StartThreadInput {
  repoPath: string;
  message: string;
  title: string;
  baseBranch: string;
  branchName: string;
  provider?: string;
  model?: string;
  effort?: string;
}

export interface StartThreadResult {
  threadId: string;
  link: string | null;
  runId: string | null;
  worktreePath: string | null;
}

export type Readiness = { ok: true } | { ok: false; reason: string };

export interface Runner {
  ready(): Promise<Readiness>;
  start(input: StartThreadInput): Promise<StartThreadResult>;
  send(threadId: string, message: string): Promise<{ runId: string | null }>;
  list(repoPath: string): Promise<ThreadState[]>;
  show(threadId: string): Promise<ThreadState | undefined>;
  open(link: string): Promise<void>;
}
