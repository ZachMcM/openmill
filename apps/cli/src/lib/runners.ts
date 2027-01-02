import * as p from "@clack/prompts";
import {
  RUNNER_LABELS,
  isAgent,
  supportedAgentVersion,
  unsupportedAgent,
  type RunnerName,
} from "@openmill/core";
import { requireRex } from "@openmill/worker";
import pc from "picocolors";
import { agentOptions, RUNNER_OPTIONS } from "./config-prompts.ts";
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

export async function selectAgent(runner: RunnerName, current?: string | null): Promise<string> {
  return answer(
    await p.select<string>({
      message: "Which agent should jobs use by default?",
      options: agentOptions(runner),
      initialValue: current ?? undefined,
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

export function pickAgent(
  runner: RunnerName,
  first: string,
  interactive: boolean,
): Promise<Picked<string>> {
  return pickUsable(first, interactive, {
    retry: "Choose another agent",
    verb: "install or update",
    label: (agent) => agent,
    verify: verifyAgent,
    select: (current) => selectAgent(runner, current),
  });
}

export function todoReminder(...picks: Array<Picked<unknown> | undefined>): string | undefined {
  const todos = picks.flatMap((pick) => pick?.todo ?? []);

  return todos.length > 0
    ? `Before you add jobs, ${todos.join(" and ")}. Run ${pc.bold("openmill doctor")} to check.`
    : undefined;
}
