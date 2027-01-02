import {
  AGENTS,
  CLEARABLE_KEYS,
  RUNNER_LABELS,
  agentModelError,
  type ClearableKey,
  type Config,
  type RepoConfig,
  type ResolvedRepoConfig,
  type RecordedRunner,
} from "@openmill/core";
import pc from "picocolors";
import { verifyAgent } from "./runners.ts";
import { warn } from "./ui.ts";

// Loose enough for old jobs, whose runner and agent may not be selectable any more.
type Settings = { runner: RecordedRunner } & Partial<Record<ClearableKey, string | null>>;

export interface ConfigSnapshot {
  config: Config;
  repo?: { overrides: RepoConfig; resolved: ResolvedRepoConfig };
}

// Jobs that ran in T3 Code could leave every setting to its project.
export function settingFields({ runner, agent, model, effort }: Settings): Array<[string, string]> {
  const native = runner === "t3" ? "(T3 Code default)" : "(agent default)";

  return [
    ["runner", RUNNER_LABELS[runner]],
    ["agent", agent ?? pc.dim(runner === "t3" ? native : "(none)")],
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
    agent ?? (runner === "t3" ? "default agent" : "no agent"),
    model ?? "default model",
    effort ?? "default effort",
  ].join(" / ");
}

// Says why new jobs with these config values would fail.
export function settingsProblem(
  { runner, agent, model }: Settings,
  inRepo = false,
): string | undefined {
  return agent
    ? agentModelError(agent, model)
    : `${RUNNER_LABELS[runner]} needs an agent. Set one with openmill config set agent <${AGENTS.join("|")}>${inRepo ? " --repo <path>" : ""}, or pass --agent for each job`;
}

export function warnProblem(settings: Settings, inRepo = false): void {
  const problem = settingsProblem(settings, inRepo);

  if (problem) {
    warn(problem);
  }
}

export async function warnConfiguredSettings({ config, repo }: ConfigSnapshot): Promise<void> {
  const settings = repo?.resolved ?? config;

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

// Changing a runner or agent makes the server remove the settings saved for the old one.
export function reportRemoved(
  before: ConfigSnapshot,
  after: ConfigSnapshot,
  changed: string,
): void {
  const saved = ({ config, repo }: ConfigSnapshot) => repo?.overrides ?? config;
  const removed = CLEARABLE_KEYS.filter(
    (key) => key !== changed && saved(before)[key] && saved(after)[key] === undefined,
  );

  if (removed.length > 0) {
    console.log(pc.dim(`also removed ${removed.join(", ")} from the previous ${changed}`));
  }
}
