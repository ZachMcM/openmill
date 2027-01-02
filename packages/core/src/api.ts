import { z } from "zod";
import { RUNNERS, type RecordedRunner, type RunnerName } from "./runners.ts";
import type { FollowupTrigger } from "./followups.ts";
import type { WorkerPresence } from "./state-api.ts";
import { FINISHED_STATES, JOB_STATES, type JobState } from "./states.ts";
import { ID_SOURCES, type TargetKind } from "./targets.ts";

export const PROTOCOL_VERSION = 2;

export interface TunnelStatus {
  state: "connecting" | "connected" | "reconnecting";
  lastError: string | null;
}

export interface WorkerStatus {
  version: string;
  pid: number;
  workerId: string;
  workerName: string;
  activeServer: string;
  serverConnected: boolean;
  // Null when the active server is local.
  tunnel: TunnelStatus | null;
  // Set when the server works but runs another version.
  serverWarning: string | null;
  running: number;
  queued: number;
  serverVersion: string | null;
  serverProtocolVersion: number | null;
  workers: WorkerPresence[];
}

export const PENDING_ACTIONS = ["cancel", "prune"] as const;

export type PendingAction = (typeof PENDING_ACTIONS)[number];

export const jobTargetSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("file"), path: z.string().min(1) }),
  z.object({ kind: z.literal("linear"), url: z.string().url() }),
  z.object({ kind: z.literal("jira"), url: z.string().url() }),
  z.object({ kind: z.literal("notion"), url: z.string().url() }),
  z.object({ kind: z.literal("github"), url: z.string().url() }),
  z.object({ kind: z.literal("prompt"), text: z.string().min(1) }),
  z.object({ kind: z.literal("none") }),
]);

const clearableSetting = z.string().trim().min(1, "must not be empty").nullable().optional();

export const executionOverridesSchema = z.object({
  runner: z.enum(RUNNERS).optional(),
  agent: clearableSetting,
  model: clearableSetting,
  effort: clearableSetting,
});

export const handoffRequestSchema = executionOverridesSchema;

export type HandoffRequest = z.infer<typeof handoffRequestSchema>;

export const suggestIdSchema = z.object({
  repo: z.string().min(1),
  target: jobTargetSchema,
});

const addJobSchema = suggestIdSchema.extend({
  id: z.string().min(1).optional(),
  idSource: z.enum(ID_SOURCES).default("explicit"),
  dependsOn: z.array(z.string().min(1)).default([]),
  interactive: z.boolean().default(false),
  base: z.string().min(1).optional(),
  ...executionOverridesSchema.shape,
  force: z.boolean().default(false),
});

export const addRequestSchema = addJobSchema.extend({ rexBlock: z.string().optional() });

export type AddRequest = z.infer<typeof addRequestSchema>;

export const addBatchRequestSchema = z.object({
  rexBlock: z.string().optional(),
  // Settings for every job, from lowest to highest precedence. Whether one of them resets another
  // depends on the repo's config, so they can't be merged into the jobs before they get here.
  defaults: z.array(executionOverridesSchema).optional(),
  jobs: z.array(addJobSchema).min(1, "batch must contain at least one job"),
});

export type AddBatchRequest = z.infer<typeof addBatchRequestSchema>;

export type AddAction = "added" | "updated" | "requeued";

export interface AddResult {
  id: string;
  action: AddAction;
  runner: RunnerName;
  agent: string | null;
}

export interface AddBatchJobResult extends AddResult {
  dependsOn: string[];
}

export interface AddBatchResult {
  jobs: AddBatchJobResult[];
}

export const adoptRequestSchema = z.object({
  rexBlock: z.string().optional(),
  repo: z.string().min(1),
  target: z.string().min(1).optional(),
  id: z.string().min(1).optional(),
  dependsOn: z.array(z.string().min(1)).default([]),
  base: z.string().min(1).optional(),
  ...executionOverridesSchema.shape,
});

export type AdoptRequest = z.infer<typeof adoptRequestSchema>;

export interface AdoptResult {
  id: string;
  state: JobState;
  runner: RunnerName;
  agent: string | null;
  branch: string;
  prBaseBranch: string;
  prUrl: string | null;
  dependsOn: string[];
}

export const needsInputRequestSchema = z.object({
  cwd: z.string().min(1),
  reason: z.string().trim().min(1, "must not be empty"),
});

export type NeedsInputRequest = z.infer<typeof needsInputRequestSchema>;

export interface NeedsInputResult {
  id: string;
}

export interface JobSummary {
  id: string;
  repo: string;
  repoId: string;
  state: string;
  reason: string | null;
  runner: RecordedRunner;
  workerId: string | null;
  workerName: string | null;
  pendingAction: PendingAction | null;
  threadId: string | null;
  sessionLabel: string | null;
  threadLink: string | null;
  prUrl: string | null;
  prTitle: string | null;
  dependsOn: string[];
  // The job to nest this one under. It may be missing from the list this job came in.
  parentId: string | null;
  updatedAt: number;
}

export interface JobList {
  jobs: JobSummary[];
  hidden: number;
}

export interface JobsEvent {
  event: "snapshot" | "update";
  data: JobList;
}

export interface RunSummary {
  id: number;
  kind: string;
  agent: string | null;
  model: string | null;
  effort: string | null;
  gate: string | null;
  trigger: FollowupTrigger | null;
  startedAt: number;
  deliveredAt: number | null;
  endedAt: number | null;
  result: { status: string; reason?: string } | null;
}

export interface JobDetail extends JobSummary {
  targetKind: TargetKind;
  targetRef: string | null;
  interactive: boolean;
  branch: string;
  worktree: string;
  prBaseBranch: string | null;
  agent: string | null;
  model: string | null;
  effort: string | null;
  lastResult: unknown;
  // Oldest first.
  runs: RunSummary[];
}

export interface CancelResult {
  state: JobState;
  stillRunning: boolean;
  interrupted: boolean;
  // The offline worker that still has to stop the job's agent.
  offlineWorker?: string;
}

export interface RequeueResult {
  state: JobState;
  reopened?: boolean;
  sessionLabel?: string | null;
}

export interface HandoffResult {
  state: JobState;
  // Whether the new agent takes over work whose transcript couldn't be found.
  transcriptMissing: boolean;
}

export type SessionAttachTarget =
  // display is the command as a user would type it in cwd.
  | { kind: "command"; command: string[]; cwd?: string; display: string }
  | { kind: "url"; url: string }
  // Where to find a session that is already open in the runner's own app.
  | { kind: "label"; label: string };

export interface AttachResult {
  id: string;
  runner: RecordedRunner;
  target: SessionAttachTarget;
  focused?: boolean;
}

export const pruneRequestSchema = z.object({
  states: z
    .array(
      z.enum(JOB_STATES).refine((state) => FINISHED_STATES.includes(state), {
        message: `only ${FINISHED_STATES.join(", ")} jobs can be pruned`,
      }),
    )
    .min(1)
    .optional(),
  before: z.iso.datetime({ offset: true }).optional(),
  repo: z.string().min(1).optional(),
  dryRun: z.boolean().default(false),
});

export type PruneRequest = z.infer<typeof pruneRequestSchema>;

export interface PrunedJob {
  id: string;
  repo: string;
  state: string;
}

export interface PruneResult {
  pruned: PrunedJob[];
  // Jobs on other machines, deleted once their worker has cleaned up their worktrees.
  pending: Array<PrunedJob & { worker: string }>;
  held: Array<PrunedJob & { dependents: string[] }>;
  keptWorktrees: Array<{ id: string; worktree: string; reason: string }>;
}

export const jobQuerySchema = z.object({
  repo: z.string().optional(),
  repoId: z.string().min(1).optional(),
});

export type JobQuery = z.infer<typeof jobQuerySchema>;

export type JobSelector = string | JobQuery;

export const attachQuerySchema = jobQuerySchema.extend({
  // Also brings the session to the front, if its runner can.
  focus: z.literal("true").optional(),
});

export type AttachQuery = z.infer<typeof attachQuerySchema>;

export const jobListQuerySchema = z.object({
  since: z.iso.datetime({ offset: true }).optional(),
  state: z.union([z.enum(JOB_STATES), z.array(z.enum(JOB_STATES))]).optional(),
  repo: z.string().min(1).optional(),
  all: z.literal("true").optional(),
});

export type JobListQuery = z.infer<typeof jobListQuerySchema>;
