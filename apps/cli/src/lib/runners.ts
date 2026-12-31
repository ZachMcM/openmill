import * as p from "@clack/prompts";
import {
  RUNNER_LABELS,
  isAgent,
  supportedAgentVersion,
  unsupportedAgent,
  type AgentName,
  type JobSummary,
  type RecordedRunner,
  type RunnerName,
} from "@openmill/core";
import { requireRex } from "@openmill/server";
import pc from "picocolors";
import { AGENT_OPTIONS, RUNNER_OPTIONS } from "./config-prompts.ts";
import { run } from "./system.ts";
import { answer } from "./ui.ts";

export async function verifyRunner(runner: RunnerName): Promise<string> {
  switch (runner) {
    case "rex": {
      const { version, path } = await requireRex();

      return `${version} (${path})`;
    }
  }
}

export async function verifyAgent(agent: string): Promise<string> {
  if (!isAgent(agent)) {
    throw new Error(unsupportedAgent(agent));
  }

  const result = await run(agent, ["--version"]);

  if (!result.ok) {
    throw new Error(`${agent} isn't on PATH or isn't responding`);
  }

  return supportedAgentVersion(agent, result.stdout);
}

export async function selectAgent(current?: string | null): Promise<AgentName> {
  return answer(
    await p.select<AgentName>({
      message: "Which agent should jobs use by default?",
      options: AGENT_OPTIONS,
      initialValue: isAgent(current) ? current : undefined,
    }),
  );
}

// Only asks when there's more than one runner to pick from.
export async function selectRunner(current: RunnerName): Promise<RunnerName> {
  if (RUNNER_OPTIONS.length === 1) {
    return current;
  }

  return answer(
    await p.select<RunnerName>({
      message: "Where should openmill run jobs?",
      options: RUNNER_OPTIONS,
      initialValue: current,
    }),
  );
}

export interface Picked<T> {
  value: T;
  // What the user still has to do, when they continued with something that isn't usable yet.
  todo?: string;
}

interface PickOptions<T> {
  retry: string;
  verb: string;
  label: (value: T) => string;
  verify: (value: T) => Promise<string>;
  select: (current: T) => Promise<T>;
}

// Without someone to ask, a value that isn't usable throws.
async function pickUsable<T>(
  first: T,
  interactive: boolean,
  { retry, verb, label, verify, select }: PickOptions<T>,
): Promise<Picked<T>> {
  let value = first;

  while (true) {
    try {
      await verify(value);

      return { value };
    } catch (error) {
      if (!interactive) {
        throw error;
      }

      p.log.warn((error as Error).message);
    }

    const next = answer(
      await p.select({
        message: "What do you want to do?",
        options: [
          { value: "retry", label: retry },
          {
            value: "continue",
            label: `Continue with ${label(value)} (${verb} it before you add jobs)`,
          },
        ],
      }),
    );

    if (next === "continue") {
      return { value, todo: `${verb} ${label(value)}` };
    }

    value = await select(value);
  }
}

export function pickRunner(first: RunnerName, interactive: boolean): Promise<Picked<RunnerName>> {
  return pickUsable(first, interactive, {
    retry: RUNNER_OPTIONS.length === 1 ? "Check again" : "Choose another runner",
    verb: "install",
    label: (runner) => RUNNER_LABELS[runner],
    verify: verifyRunner,
    select: selectRunner,
  });
}

export function pickAgent(first: AgentName, interactive: boolean): Promise<Picked<AgentName>> {
  return pickUsable(first, interactive, {
    retry: "Choose another agent",
    verb: "install or update",
    label: (agent) => agent,
    verify: verifyAgent,
    select: selectAgent,
  });
}

export function todoReminder(...picks: Array<Picked<unknown> | undefined>): string | undefined {
  const todos = picks.flatMap((pick) => pick?.todo ?? []);

  return todos.length > 0
    ? `Before you add jobs, ${todos.join(" and ")}. Run ${pc.bold("openmill doctor")} to check.`
    : undefined;
}

export function countByRunner(jobs: readonly JobSummary[]): Map<RecordedRunner, number> {
  const counts = new Map<RecordedRunner, number>();

  for (const { runner } of jobs) {
    counts.set(runner, (counts.get(runner) ?? 0) + 1);
  }

  return counts;
}

export function unfinishedOn(runner: RecordedRunner, count: number): string {
  return `${count} unfinished ${count === 1 ? "job" : "jobs"} on ${RUNNER_LABELS[runner]}`;
}
