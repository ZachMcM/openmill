import { z } from "zod";
import { jobTargetSchema, PENDING_ACTIONS, type PendingAction } from "./api.ts";
import { RUNNERS, type RecordedRunner } from "./runners.ts";
import type { FollowupTrigger, RunKind } from "./followups.ts";
import type { PrChecks, PrState } from "./observation.ts";
import { FINISHED_STATES, JOB_STATES, type JobState } from "./states.ts";
import { ID_SOURCES, type TargetKind } from "./targets.ts";

const clearableSetting = z.string().trim().min(1, "must not be empty").nullable().optional();

export interface WorkerPresence {
  id: string;
  name: string;
  online: boolean;
  connectedAt: number | null;
}

export interface StateServerStatus {
  version: string;
  protocolVersion: number;
  pid: number;
  running: number;
  queued: number;
  workers: WorkerPresence[];
}

export const stateTriggerSchema = z.object({
  reviewId: z.string().nullable(),
  threads: z.array(z.string()),
  checks: z.array(z.string()),
  headSha: z.string(),
  threadComments: z.record(z.string(), z.string()).optional(),
  handledComments: z.record(z.string(), z.string()).optional(),
  changesRequestedReviewId: z.string().nullable().optional(),
});

export const stateRestackSchema = z.object({
  base: z.string().min(1),
  cut: z.string().min(1),
  baseSha: z.string().min(1).optional(),
  targetSha: z.string().min(1).optional(),
});

export type StateRestack = z.infer<typeof stateRestackSchema>;

export const stateTakeoverSchema = z.object({
  transcript: z.string().nullable(),
  reason: z.string().nullable(),
});

export type StateTakeover = z.infer<typeof stateTakeoverSchema>;

export const stateNextRunSchema = z.object({
  kind: z.enum(["followup", "restack"]),
  trigger: stateTriggerSchema.nullable(),
  gate: z.literal("closed").nullable(),
  startSha: z.string().nullable(),
  resume: z.boolean(),
  restack: stateRestackSchema.optional(),
});

export type StateNextRun = z.infer<typeof stateNextRunSchema>;

export const stateRunResultSchema = z.object({
  status: z.enum(["done", "needs_input", "failed", "cancelled"]),
  reason: z.string().optional(),
});

export type StateRunResult = z.infer<typeof stateRunResultSchema>;

export const statePrCheckSchema = z.object({
  name: z.string(),
  status: z.string(),
  conclusion: z.string().nullable(),
  kind: z.literal("status").optional(),
});

export const statePrChecksSchema = z.object({
  state: z.string().nullable(),
  checks: z.array(statePrCheckSchema),
  total: z.number().int().optional(),
});

export const statePrStateSchema = z.enum(["OPEN", "CLOSED", "MERGED"]);

export interface StateJob {
  key: number;
  id: string;
  repoId: string;
  repoPath: string;
  targetKind: TargetKind;
  targetRef: string | null;
  interactive: boolean;
  baseBranch: string | null;
  prBaseBranch: string | null;
  requestedBase: string | null;
  branchName: string;
  worktreePath: string;
  runner: RecordedRunner;
  agent: string | null;
  model: string | null;
  effort: string | null;
  state: JobState;
  blockedReason: string | null;
  pendingInputReason: string | null;
  waitReason: string | null;
  prUrl: string | null;
  prTitle: string | null;
  threadId: string | null;
  sessionLabel: string | null;
  threadLink: string | null;
  agentSessionId: string | null;
  rexSessionId: string | null;
  takeover: StateTakeover | null;
  nextRun: StateNextRun | null;
  restack: StateRestack | null;
  workerId: string | null;
  workerName: string | null;
  pendingAction: PendingAction | null;
  createdAt: number;
  updatedAt: number;
}

export interface StateRun {
  id: number;
  jobKey: number;
  agent: string | null;
  model: string | null;
  effort: string | null;
  kind: RunKind;
  trigger: FollowupTrigger | null;
  gate: "closed" | null;
  startSha: string | null;
  restack: StateRestack | null;
  threadId: string | null;
  runnerRunId: string | null;
  statusAt: number | null;
  deliveredAt: number | null;
  startedAt: number;
  endedAt: number | null;
  result: StateRunResult | null;
}

export interface StateObservation {
  jobKey: number;
  prUrl: string;
  polledAt: number;
  state: PrState;
  headSha: string;
  checks: PrChecks;
  unresolvedThreads: string[];
  heldThreads: string[];
  latestReviewId: string | null;
  threadComments: Record<string, string>;
  changesRequestedReviewId: string | null;
  readyNotifiedSha: string | null;
  mergeable: boolean | null;
}

export type StateDependency = [jobKey: number, dependsOnKey: number];

export interface WorkerStateSnapshot {
  serverId?: string;
  revision?: number;
  jobs: StateJob[];
  runs: StateRun[];
  observations: StateObservation[];
  dependencies: StateDependency[];
}

export interface WorkerStateEvent {
  event: "snapshot" | "update";
  data: WorkerStateSnapshot;
}

export const stateSuggestIdSchema = z.object({
  repoId: z.string().min(1),
  repoPath: z.string().min(1).optional(),
  target: jobTargetSchema,
  existingBranchIds: z.array(z.string()).optional(),
});

export type StateSuggestIdRequest = z.infer<typeof stateSuggestIdSchema>;

export const stateAddJobSchema = z.object({
  repoId: z.string().min(1),
  repoPath: z.string().min(1),
  target: jobTargetSchema,
  id: z.string().min(1).optional(),
  idSource: z.enum(ID_SOURCES).optional(),
  dependsOn: z.array(z.string().min(1)).optional(),
  interactive: z.boolean().optional(),
  base: z.string().min(1).optional(),
  worktreePath: z.string().min(1).optional(),
  worktreesDir: z.string().min(1).optional(),
  runner: z.enum(RUNNERS),
  agent: clearableSetting,
  model: clearableSetting,
  effort: clearableSetting,
  rexSessionId: z.string().nullable().optional(),
  force: z.boolean().optional(),
});

export type StateAddJobInput = z.infer<typeof stateAddJobSchema>;

export const stateAddRequestSchema = stateAddJobSchema.extend({
  workerId: z.string().min(1),
  workerName: z.string().min(1),
  existingBranchIds: z.array(z.string()).optional(),
});

export type StateAddRequest = z.infer<typeof stateAddRequestSchema>;

export const stateAddBatchRequestSchema = z.object({
  workerId: z.string().min(1),
  workerName: z.string().min(1),
  existingBranchIdsByRepo: z.record(z.string(), z.array(z.string())).optional(),
  worktreesDir: z.string().min(1).optional(),
  jobs: z.array(stateAddJobSchema).min(1, "batch must contain at least one job"),
});

export type StateAddBatchRequest = z.infer<typeof stateAddBatchRequestSchema>;

export const stateAdoptedPrSchema = z.object({
  number: z.number().int().positive(),
  url: z.string().url(),
  title: z.string(),
  baseRefName: z.string().min(1),
});

export type StateAdoptedPr = z.infer<typeof stateAdoptedPrSchema>;

export const stateAdoptRequestSchema = z.object({
  repoId: z.string().min(1),
  repoPath: z.string().min(1),
  workerId: z.string().min(1),
  workerName: z.string().min(1),
  branch: z.string().min(1),
  id: z.string().min(1).optional(),
  dependsOn: z.array(z.string().min(1)).optional(),
  base: z.string().min(1).optional(),
  baseBranch: z.string().min(1).optional(),
  prBaseBranch: z.string().min(1).optional(),
  defaultBranch: z.string().min(1).optional(),
  worktreePath: z.string().min(1).optional(),
  worktreesDir: z.string().min(1).optional(),
  runner: z.enum(RUNNERS),
  agent: clearableSetting,
  model: clearableSetting,
  effort: clearableSetting,
  rexSessionId: z.string().nullable().optional(),
  pr: stateAdoptedPrSchema.optional(),
});

export type StateAdoptRequest = z.infer<typeof stateAdoptRequestSchema>;

export const stateJobQuerySchema = z.object({
  repoId: z.string().min(1).optional(),
  repoPath: z.string().min(1).optional(),
  exact: z.literal("true").optional(),
});

export type StateJobQuery = z.infer<typeof stateJobQuerySchema>;

export const stateJobListQuerySchema = z.object({
  since: z.iso.datetime({ offset: true }).optional(),
  state: z.union([z.enum(JOB_STATES), z.array(z.enum(JOB_STATES))]).optional(),
  repoId: z.string().min(1).optional(),
  repoPath: z.string().min(1).optional(),
  workerId: z.string().min(1).optional(),
  all: z.literal("true").optional(),
});

export type StateJobListQuery = z.infer<typeof stateJobListQuerySchema>;

export interface StateCancelResult {
  state: "cancelled";
  workerId: string | null;
  workerName: string | null;
  workerOnline: boolean;
  pendingInterrupt: boolean;
}

export interface StateRequeueResult {
  state: JobState;
}

export const statePruneRequestSchema = z.object({
  states: z
    .array(
      z.enum(JOB_STATES).refine((state) => FINISHED_STATES.includes(state), {
        message: `only ${FINISHED_STATES.join(", ")} jobs can be pruned`,
      }),
    )
    .min(1)
    .optional(),
  before: z.iso.datetime({ offset: true }).optional(),
  repoId: z.string().min(1).optional(),
  dryRun: z.boolean().optional(),
});

export type StatePruneRequest = z.infer<typeof statePruneRequestSchema>;

export interface StatePrunedJob {
  key: number;
  id: string;
  repo: string;
  repoId: string;
  state: string;
  workerId: string | null;
  workerName: string | null;
}

export interface StatePruneResult {
  pruned: StatePrunedJob[];
  pendingCleanup: StatePrunedJob[];
  held: Array<StatePrunedJob & { dependents: string[] }>;
  keptWorktrees: Array<{ id: string; worktree: string; reason: string }>;
}

export const workerStateQuerySchema = z.object({
  workerId: z.string().min(1),
});

export const workerEventsQuerySchema = z.object({
  workerId: z.string().min(1),
  workerName: z.string().min(1),
});

export const claimLaunchRequestSchema = z.object({
  workerId: z.string().min(1),
});

export type ClaimLaunchRequest = z.infer<typeof claimLaunchRequestSchema>;

export interface ClaimLaunchResult {
  revision?: number;
  job: StateJob;
  run: StateRun;
  stackParent: StateJob | null;
  resumed: boolean;
}

export const parentMovedSchema = z.object({
  base: z.string().min(1).optional(),
  cut: z.string().min(1),
  targetSha: z.string().min(1).optional(),
});

export const parentMergedSchema = z.object({
  base: z.string().min(1).optional(),
  cut: z.string().min(1),
});

export const statePatchJobSchema = z.object({
  runner: z.enum(RUNNERS).optional(),
  worktreePath: z.string().min(1).optional(),
  threadLink: z.string().nullable().optional(),
  workerId: z.string().min(1).optional(),
  from: z.array(z.enum(JOB_STATES)).min(1).optional(),
  state: z.enum(JOB_STATES).optional(),
  agent: clearableSetting,
  model: z.string().nullable().optional(),
  effort: z.string().nullable().optional(),
  baseBranch: z.string().nullable().optional(),
  prBaseBranch: z.string().nullable().optional(),
  threadId: z.string().nullable().optional(),
  sessionLabel: z.string().nullable().optional(),
  agentSessionId: z.string().nullable().optional(),
  prUrl: z.string().nullable().optional(),
  prTitle: z.string().nullable().optional(),
  blockedReason: z.string().nullable().optional(),
  pendingInputReason: z.string().nullable().optional(),
  waitReason: z.string().nullable().optional(),
  takeover: stateTakeoverSchema.nullable().optional(),
  nextRun: stateNextRunSchema.nullable().optional(),
  restack: stateRestackSchema.nullable().optional(),
  pendingAction: z.enum(PENDING_ACTIONS).nullable().optional(),
  parentMoved: parentMovedSchema.optional(),
  parentMerged: parentMergedSchema.optional(),
});

export type StatePatchJobRequest = z.infer<typeof statePatchJobSchema>;

export const stateCreateRunSchema = z.object({
  workerId: z.string().min(1),
  setState: z.literal("running").optional(),
  runnerRunId: z.string().nullable().optional(),
  agent: z.string().nullable().optional(),
  model: z.string().nullable().optional(),
  effort: z.string().nullable().optional(),
  kind: z.enum(["feature", "followup", "restack"]).optional(),
  trigger: stateTriggerSchema.nullable().optional(),
  gate: z.literal("closed").nullable().optional(),
  startSha: z.string().nullable().optional(),
  restack: stateRestackSchema.nullable().optional(),
  threadId: z.string().nullable().optional(),
  statusAt: z.number().int().nullable().optional(),
  deliveredAt: z.number().int().nullable().optional(),
});

export type StateCreateRunRequest = z.infer<typeof stateCreateRunSchema>;

export const statePatchRunSchema = z.object({
  runnerRunId: z.string().nullable().optional(),
  threadId: z.string().nullable().optional(),
  trigger: stateTriggerSchema.nullable().optional(),
  statusAt: z.number().int().nullable().optional(),
  deliveredAt: z.number().int().nullable().optional(),
  endedAt: z.number().int().nullable().optional(),
  result: stateRunResultSchema.nullable().optional(),
});

export type StatePatchRunRequest = z.infer<typeof statePatchRunSchema>;

export const stateSaveObservationSchema = z.object({
  workerId: z.string().min(1).optional(),
  prUrl: z.string().min(1),
  polledAt: z.number().int(),
  state: statePrStateSchema,
  headSha: z.string(),
  checks: statePrChecksSchema,
  unresolvedThreads: z.array(z.string()).optional(),
  heldThreads: z.array(z.string()).optional(),
  latestReviewId: z.string().nullable().optional(),
  threadComments: z.record(z.string(), z.string()).optional(),
  changesRequestedReviewId: z.string().nullable().optional(),
  readyNotifiedSha: z.string().nullable().optional(),
  mergeable: z.boolean().nullable().optional(),
  prTitle: z.string().optional(),
});

export type StateSaveObservationRequest = z.infer<typeof stateSaveObservationSchema>;

export interface DeleteJobResult {
  deleted: true;
  key: number;
  revision?: number;
}
