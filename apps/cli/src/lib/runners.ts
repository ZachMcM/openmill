import * as p from "@clack/prompts";
import {
  RUNNER_LABELS,
  RUNNERS,
  isAgent,
  supportedAgentVersion,
  unsupportedAgent,
  type AgentName,
  type JobSummary,
  type RunnerName,
} from "@openmill/core";
import { requireRex } from "@openmill/server";
import pc from "picocolors";
import { AGENT_OPTIONS } from "./config-prompts.ts";
import { run } from "./system.ts";
import { answer } from "./ui.ts";

export async function verifyRunner(runner: RunnerName): Promise<string> {
  if (runner === "rex") {
    const { version, path } = await requireRex();

    return `${version} (${path})`;
  }

  const result = await run("t3", ["--version"]);

  if (!result.ok) {
    throw new Error("t3 isn't on PATH or isn't responding; install T3 Code and its t3 CLI");
  }

  return result.stdout.trim();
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
      message: "Which agent should Rex jobs use by default?",
      options: AGENT_OPTIONS,
      initialValue: isAgent(current) ? current : undefined,
    }),
  );
}

export async function selectRunner(current: RunnerName): Promise<RunnerName> {
  return answer(
    await p.select<RunnerName>({
      message: "Where should openmill run jobs?",
      options: [
        { value: "t3", label: RUNNER_LABELS.t3, hint: "each job is a T3 Code thread" },
        { value: "rex", label: RUNNER_LABELS.rex, hint: "each job is a terminal tab" },
      ],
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
  noun: string;
  verb: string;
  label: (value: T) => string;
  verify: (value: T) => Promise<string>;
  select: (current: T) => Promise<T>;
}

// Without someone to ask, a value that isn't usable throws.
async function pickUsable<T>(
  first: T,
  interactive: boolean,
  { noun, verb, label, verify, select }: PickOptions<T>,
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
          { value: "choose", label: `Choose another ${noun}` },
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
    noun: "runner",
    verb: "install",
    label: (runner) => RUNNER_LABELS[runner],
    verify: verifyRunner,
    select: selectRunner,
  });
}

export function pickAgent(first: AgentName, interactive: boolean): Promise<Picked<AgentName>> {
  return pickUsable(first, interactive, {
    noun: "agent",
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

export function countByRunner(jobs: readonly JobSummary[]): Map<RunnerName, number> {
  const counts = RUNNERS.map((runner): [RunnerName, number] => [
    runner,
    jobs.filter((job) => job.runner === runner).length,
  ]);

  return new Map(counts.filter(([, count]) => count > 0));
}

export function unfinishedOn(runner: RunnerName, count: number): string {
  return `${count} unfinished ${count === 1 ? "job" : "jobs"} on ${RUNNER_LABELS[runner]}`;
}
