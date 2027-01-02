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

export interface RunnerConfig {
  agent?: string | null;
  model?: string | null;
  effort?: string | null;
}

export type RunnerConfigs = Partial<Record<RunnerName, RunnerConfig>>;
type ExecutionBase = ExecutionOverrides & { runner: RunnerName; runners?: RunnerConfigs };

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
  base: ExecutionBase,
  ...layers: readonly ExecutionOverrides[]
): ExecutionSettings {
  const defaults = (runner: RunnerName): ExecutionSettings => {
    const { agent = null, model = null, effort = null } = base.runners?.[runner] ?? {};

    return { runner, agent, model, effort };
  };
  // A queued job's saved settings take precedence until it switches runners.
  let settings = applyLayer(defaults(base.runner), base);

  for (const layer of layers) {
    if (layer.runner !== undefined && layer.runner !== settings.runner) {
      settings = defaults(layer.runner);
    }

    settings = applyLayer(settings, layer);
  }

  return settings;
}

function applyLayer(inherited: ExecutionSettings, layer: ExecutionOverrides): ExecutionSettings {
  const { runner } = inherited;
  const { agent = inherited.agent } = layer;
  const sameAgent = agent === inherited.agent;
  const {
    model = sameAgent ? inherited.model : null,
    effort = sameAgent ? inherited.effort : null,
  } = layer;

  return { runner, agent, model, effort };
}
