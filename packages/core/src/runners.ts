// The runners new jobs can use.
export const RUNNERS = ["rex"] as const;
// The agents openmill knows by name. On Rex, each name is the command that starts the agent.
export const AGENTS = ["claude", "codex", "pi", "grok", "agy"] as const;

export type RunnerName = (typeof RUNNERS)[number];
// Jobs from older versions can also be on T3 Code, which can't be selected any more.
export type RecordedRunner = RunnerName | "t3";
export type AgentName = (typeof AGENTS)[number];

export const RUNNER_LABELS: Record<RecordedRunner, string> = { t3: "T3 Code", rex: "Rex" };

export type RunnerKind = "multiplexer" | "ade" | "agent";

export interface RunnerDescriptor {
  kind: RunnerKind;
  label: string;
  agents: readonly string[] | null;
  requiresAgent: boolean;
  managesWorktree: boolean;
}

const descriptors: Record<RecordedRunner, RunnerDescriptor> = {
  rex: {
    kind: "multiplexer",
    label: RUNNER_LABELS.rex,
    agents: AGENTS,
    requiresAgent: true,
    managesWorktree: false,
  },
  t3: {
    kind: "ade",
    label: RUNNER_LABELS.t3,
    agents: null,
    requiresAgent: false,
    managesWorktree: true,
  },
};

export function runnerDescriptor(runner: RecordedRunner): RunnerDescriptor {
  return descriptors[runner];
}

export function runnerSupportsAgent(runner: RecordedRunner, agent: string): boolean {
  return descriptors[runner].agents?.includes(agent) ?? false;
}

export function runnerRequiresAgent(runner: RecordedRunner): boolean {
  return descriptors[runner].requiresAgent;
}

export function runnerManagesWorktree(runner: RecordedRunner): boolean {
  return descriptors[runner].managesWorktree;
}

export function isRunner(name: unknown): name is RunnerName {
  return (RUNNERS as readonly unknown[]).includes(name);
}

export function isAgent(name: string | null | undefined): name is AgentName {
  return name != null && runnerSupportsAgent("rex", name);
}

export function unsupportedAgent(name: string | null | undefined): string {
  return `${RUNNER_LABELS.rex} can't run ${name ? `the agent "${name}"` : "a job without an agent"}; use one of ${AGENTS.join(", ")}`;
}
