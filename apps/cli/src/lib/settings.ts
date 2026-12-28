import {
  AGENTS,
  CLEARABLE_KEYS,
  RUNNER_LABELS,
  type ClearableKey,
  type Config,
  type RepoConfig,
  type ResolvedRepoConfig,
  type RunnerName,
} from "@openmill/core";
import pc from "picocolors";
import { verifyAgent } from "./runners.ts";
import { warn } from "./ui.ts";

type Settings = Pick<Config, "runner" | ClearableKey>;

export interface ConfigSnapshot {
  config: Config;
  repo?: { overrides: RepoConfig; resolved: ResolvedRepoConfig };
}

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
  { runner, agent, model, effort }: Settings,
  inRepo = false,
): string | undefined {
  const set = (setting: string) =>
    `openmill config set ${setting}${inRepo ? " --repo <path>" : ""}`;

  if (runner === "rex") {
    return agent
      ? undefined
      : `Rex needs an agent. Set one with ${set(`agent <${AGENTS.join("|")}>`)}, or pass --agent for each job`;
  }

  if (agent && !model) {
    return `T3 Code needs a model to use the agent "${agent}". Set one with ${set("model <name>")}, or go back to the T3 Code project's defaults with ${set("agent default")}`;
  }

  if (model && !agent) {
    return `T3 Code needs an agent to use the model "${model}". Set the agent and then the model, or clear the model with ${set("model default")}`;
  }

  return effort && !agent
    ? `T3 Code needs an agent and a model to use the effort "${effort}". Set an agent and model, or clear the effort with ${set("effort default")}`
    : undefined;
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
  uses: ReadonlyArray<{ runner: RunnerName; agent?: string | null }>,
): Promise<void> {
  const agents = new Set(
    uses.flatMap(({ runner, agent }) => (runner === "rex" && agent ? agent : [])),
  );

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
