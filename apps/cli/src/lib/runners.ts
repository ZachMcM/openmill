import * as p from "@clack/prompts";
import {
  AGENTS,
  RUNNER_LABELS,
  RUNNERS,
  type AgentName,
  type JobSummary,
  type RunnerName,
} from "@openmill/core";
import { requireRex } from "@openmill/server";
import { run } from "./system.ts";
import { answer } from "./ui.ts";
import { supportedAgentVersion } from "./versions.ts";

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

export async function verifyAgent(agent: AgentName): Promise<string> {
  const result = await run(agent, ["--version"]);

  if (!result.ok) {
    throw new Error(`${agent} isn't on PATH or isn't responding`);
  }

  return supportedAgentVersion(agent, result.stdout);
}

export async function selectAgent(current?: AgentName): Promise<AgentName> {
  return answer(
    await p.select<AgentName>({
      message: "Which agent should Rex jobs use by default?",
      options: AGENTS.map((value) => ({ value })),
      initialValue: current,
    }),
  );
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
