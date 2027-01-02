import {
  runnerDescriptor,
  resolveExecution,
  CLEARABLE_KEYS,
  RUNNER_LABELS,
  type ClearableKey,
  type RecordedRunner,
} from "@openmill/core";
import pc from "picocolors";
import type { LocalConfigSnapshot } from "./config-prompts.ts";
import { verifyAgent } from "./runners.ts";
import { warn } from "./ui.ts";

// Loose enough for old jobs, whose runner and agent may not be selectable any more.
type Settings = { runner: RecordedRunner } & Partial<Record<ClearableKey, string | null>>;

// Jobs that ran in T3 Code could leave every setting to its project.
export function settingFields({ runner, agent, model, effort }: Settings): Array<[string, string]> {
  const native = runner === "t3" ? "(T3 Code default)" : "(agent default)";

  return [
    ["runner", RUNNER_LABELS[runner]],
    ...(runnerDescriptor(runner).agents
      ? [["agent", agent ?? pc.dim("(none)")] as [string, string]]
      : []),
    ["model", model ?? pc.dim(native)],
    ["effort", effort ?? pc.dim(runner === "t3" && model ? "(model default)" : native)],
  ];
}

export function settingsLabel({ runner, agent, model, effort }: Settings): string {
  if (runner === "t3" && !agent && !model && !effort) {
    return `${RUNNER_LABELS.t3} / project defaults`;
  }

  return [
    RUNNER_LABELS[runner],
    ...(runnerDescriptor(runner).agents ? [agent ?? "no agent"] : []),
    model ?? "default model",
    effort ?? "default effort",
  ].join(" / ");
}

// Says why new jobs with these config values would fail.
export function settingsProblem({ runner, agent }: Settings, inRepo = false): string | undefined {
  const { agents, requiresAgent } = runnerDescriptor(runner);

  return agent || !agents || !requiresAgent
    ? undefined
    : `${RUNNER_LABELS[runner]} needs an agent. Set one with openmill config set agent <${agents.join("|")}>${inRepo ? " --repo <path>" : ""}, or pass --agent for each job`;
}

export function warnProblem(settings: Settings, inRepo = false): void {
  const problem = settingsProblem(settings, inRepo);

  if (problem) {
    warn(problem);
  }
}

export async function warnConfiguredSettings({
  config,
  repo,
  runner,
}: LocalConfigSnapshot): Promise<void> {
  const settings = resolveExecution(repo?.resolved ?? config, { runner });

  warnProblem(settings, repo !== undefined);
  await warnUnusableAgents([settings]);
}

export async function warnUnusableAgents(
  uses: ReadonlyArray<{ agent?: string | null }>,
): Promise<void> {
  const agents = new Set(uses.flatMap(({ agent }) => agent ?? []));

  for (const agent of agents) {
    try {
      await verifyAgent(agent);
    } catch (error) {
      warn((error as Error).message);
    }
  }
}

function saved({ config, repo, runner }: LocalConfigSnapshot) {
  return (repo?.overrides ?? config).runners?.[runner] ?? {};
}

export function reportRemoved(
  before: LocalConfigSnapshot,
  after: LocalConfigSnapshot,
  changed: string,
): void {
  if (changed !== "agent") return;

  const removed = CLEARABLE_KEYS.filter(
    (key) => key !== changed && saved(before)[key] && saved(after)[key] === undefined,
  );

  if (removed.length > 0) {
    console.log(pc.dim(`also removed ${removed.join(", ")} from the previous ${changed}`));
  }
}
