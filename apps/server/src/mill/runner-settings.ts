import {
  AGENTS,
  isAgent,
  modelDefaults,
  type ParsedValue,
  type ResolvedRepoConfig,
  type RunnerName,
  unsupportedAgent,
} from "@openmill/core";

export interface RunnerSettings {
  runner: RunnerName;
  agent: string | null;
  model: string | null;
  effort: string | null;
}

// Fills in what the job leaves out from its repo's config.
export function resolveRunnerSettings(
  config: ResolvedRepoConfig,
  settings: RunnerSettings,
): ParsedValue<RunnerSettings> {
  const { runner } = settings;

  if (runner === "t3") {
    const defaults = modelDefaults(config, runner);
    const model = settings.model ?? defaults.model ?? null;
    // T3 Code can't set an agent without a model, so a configured one only applies along with one.
    const agent = settings.agent ?? (model === null ? null : config.agent) ?? null;
    const error = modelOverrideError(agent, model, settings.effort);

    if (error) {
      return { ok: false, error };
    }

    // T3 Code can't set an effort without an agent and model.
    const effort =
      settings.effort ?? (agent !== null && model !== null ? defaults.effort : null) ?? null;

    return { ok: true, value: { runner, agent, model, effort } };
  }

  const agent = settings.agent ?? config.agent;

  if (!agent) {
    return {
      ok: false,
      error: `no agent for this job; pass --agent or run openmill config set agent <${AGENTS.join("|")}>`,
    };
  }

  if (!isAgent(agent)) {
    return { ok: false, error: unsupportedAgent(agent) };
  }

  const defaults = modelDefaults(config, runner, agent);

  return {
    ok: true,
    value: {
      runner,
      agent,
      model: settings.model ?? defaults.model ?? null,
      effort: settings.effort ?? defaults.effort ?? null,
    },
  };
}

function modelOverrideError(
  agent: string | null,
  model: string | null,
  effort: string | null,
): string | undefined {
  if (agent !== null && model === null) {
    return "--agent requires --model on T3 Code";
  }

  if (effort !== null && (agent === null || model === null)) {
    return "--effort requires --agent and --model on T3 Code";
  }

  return undefined;
}
