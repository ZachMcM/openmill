import { runnerSupportsAgent, isRunner, type RecordedRunner, type RunnerName } from "./runners.ts";

// A null model or effort means the agent's own default.
export interface ExecutionSettings {
  runner: RunnerName;
  agent: string | null;
  model: string | null;
  effort: string | null;
}

// A missing key inherits, and null clears an inherited value.
export type ExecutionOverrides = Partial<ExecutionSettings>;

type ExecutionBase = ExecutionOverrides & Pick<ExecutionSettings, "runner">;

// What re-adding an unstarted job starts from, or undefined when it was saved for a runner or agent
// that can't be used any more.
export function savedExecution({
  runner,
  agent,
  model,
  effort,
}: Pick<ExecutionSettings, "model" | "effort"> & {
  runner: RecordedRunner;
  agent: string | null;
}): ExecutionSettings | undefined {
  return isRunner(runner) && (agent === null || runnerSupportsAgent(runner, agent))
    ? { runner, agent, model, effort }
    : undefined;
}

// Applies layers from lowest to highest precedence. An agent belongs to its runner, and a model and
// effort belong to their agent, so a layer that changes one drops what it inherited below it.
export function resolveExecution(
  { runner, agent = null, model = null, effort = null }: ExecutionBase,
  ...layers: readonly ExecutionOverrides[]
): ExecutionSettings {
  let settings: ExecutionSettings = { runner, agent, model, effort };

  for (const layer of layers) {
    settings = applyLayer(settings, layer);
  }

  return settings;
}

function applyLayer(inherited: ExecutionSettings, layer: ExecutionOverrides): ExecutionSettings {
  const { runner = inherited.runner } = layer;
  const sameRunner = runner === inherited.runner;
  const { agent = sameRunner ? inherited.agent : null } = layer;
  const sameAgent = sameRunner && agent === inherited.agent;
  const {
    model = sameAgent ? inherited.model : null,
    effort = sameAgent ? inherited.effort : null,
  } = layer;

  return { runner, agent, model, effort };
}
