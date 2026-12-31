import { basename } from "node:path";
import { isAgent, type AgentName } from "@openmill/core";
import { z } from "zod";
import type { SessionState } from "../types.ts";

// The exit code a shell uses for a command it can't find.
const NOT_FOUND_EXIT_CODE = 127;

// Antigravity asks for a sign-in for about a second at every start, until it loads the saved one.
const AUTH_SETTLE_MS = 5_000;

const processSchema = z.object({
  child: z.object({ cwd: z.string().optional() }).nullish(),
  last_exit: z.object({ exit_code: z.number().optional() }).nullish(),
  foreground: z
    .object({ pid: z.number(), name: z.string(), argv0: z.string().optional() })
    .nullish(),
});

const statusSchema = z.object({
  records: z.array(
    z.object({
      id: z.string().optional(),
      state: z.string(),
      kind: z.string().optional(),
      msg: z.string().optional(),
      updated_at: z.coerce.date(),
      owner: z.object({ pid: z.number(), name: z.string() }).nullish(),
    }),
  ),
});

type StatusRecord = z.infer<typeof statusSchema>["records"][number];

// Rex restores blocks as a login shell after a server restart.
const SHELLS = new Set([
  "login",
  "sh",
  "ash",
  "bash",
  "csh",
  "dash",
  "fish",
  "ksh",
  "nu",
  "pwsh",
  "tcsh",
  "zsh",
]);

export type Occupant =
  | { kind: "agent"; agent: AgentName; pid: number }
  | { kind: "shell" }
  | { kind: "exited"; notFound: boolean }
  | { kind: "other"; name: string | null };

export function parseOccupant(process: unknown): Occupant {
  const { last_exit: lastExit, foreground } = processSchema.parse(process);

  if (lastExit) {
    return { kind: "exited", notFound: lastExit.exit_code === NOT_FOUND_EXIT_CODE };
  }

  if (!foreground) {
    return { kind: "other", name: null };
  }

  // Pi runs as node, and Grok's binary can be named after its version.
  const agent = [foreground.name, basename(foreground.argv0 ?? "")].find(isAgent);

  if (agent) {
    return { kind: "agent", agent, pid: foreground.pid };
  }

  return SHELLS.has(foreground.name) ? { kind: "shell" } : { kind: "other", name: foreground.name };
}

// The folder of the program the tab was opened with.
export function parseCwd(process: unknown): string | undefined {
  return processSchema.parse(process).child?.cwd;
}

function ownedRecords(status: unknown, pid: number): StatusRecord[] {
  return statusSchema.parse(status).records.filter(({ owner }) => owner?.pid === pid);
}

export function ownsStatus(status: unknown, pid: number): boolean {
  return ownedRecords(status, pid).length > 0;
}

type Turn = Pick<
  SessionState,
  "status" | "statusUpdatedAt" | "pendingRequestCount" | "pendingRequestReason" | "error"
>;

function readTurn(records: StatusRecord[], now: number): Turn {
  const blocked = records.find(({ state }) => state === "blocked");

  if (blocked) {
    const settling = blocked.kind === "auth" && now - blocked.updated_at.getTime() < AUTH_SETTLE_MS;

    // Loading a saved sign-in isn't a turn, so it must not read as the user replying.
    if (settling) {
      return {
        status: "idle",
        statusUpdatedAt: blocked.updated_at,
        pendingRequestCount: 0,
        error: null,
      };
    }

    return {
      status: "running",
      statusUpdatedAt: blocked.updated_at,
      pendingRequestCount: 1,
      ...(blocked.msg ? { pendingRequestReason: blocked.msg } : {}),
      error: null,
    };
  }

  const main = records.find(({ id }) => id === undefined);
  const turn = { statusUpdatedAt: main?.updated_at ?? null, pendingRequestCount: 0, error: null };

  switch (main?.state) {
    case undefined:
      return { ...turn, status: "idle" };
    case "working":
      return { ...turn, status: "running" };
    case "done":
    case "idle":
      return { ...turn, status: main.state };
    case "error":
      return { ...turn, status: "error", error: main.msg ?? null };
    default:
      throw new Error(`Rex reported an unknown agent status "${main?.state}"`);
  }
}

// Records with an id describe part of an agent's work, such as a background task.
export function parseSession(
  threadId: string,
  status: unknown,
  pid: number,
  now = Date.now(),
): SessionState {
  const records = ownedRecords(status, pid);

  return {
    threadId,
    ...readTurn(records, now),
    pendingBackgroundTasks: records.filter(
      ({ id, state }) => id !== undefined && state === "working",
    ).length,
  };
}
