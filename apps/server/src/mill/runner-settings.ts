import {
  AGENTS,
  modelDefaults,
  type ParsedValue,
  type ResolvedRepoConfig,
  type RunnerName,
} from "@openmill/core";
import { isAgent, unsupportedAgent } from "../runner/rex/agents.ts";

export interface RunnerSettings {
  runner: RunnerName;
  provider: string | null;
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
    const { provider } = settings;
    const defaults = modelDefaults(config, runner);
    const model = settings.model ?? defaults.model ?? null;
    const error = modelOverrideError(provider, model, settings.effort);

    if (error) {
      return { ok: false, error };
    }

    // T3 Code can't set an effort without a provider and model.
    const effort =
      settings.effort ?? (provider !== null && model !== null ? defaults.effort : null) ?? null;

    return { ok: true, value: { runner, provider, model, effort } };
  }

  const provider = settings.provider ?? config.agent;

  if (!provider) {
    return {
      ok: false,
      error: `no agent for this job; pass --provider or run openmill config set agent <${AGENTS.join("|")}>`,
    };
  }

  if (!isAgent(provider)) {
    return { ok: false, error: unsupportedAgent(provider) };
  }

  const defaults = modelDefaults(config, runner, provider);

  return {
    ok: true,
    value: {
      runner,
      provider,
      model: settings.model ?? defaults.model ?? null,
      effort: settings.effort ?? defaults.effort ?? null,
    },
  };
}

function modelOverrideError(
  provider: string | null,
  model: string | null,
  effort: string | null,
): string | undefined {
  if (provider !== null && model === null) {
    return "--provider requires --model on T3 Code";
  }

  if (effort !== null && (provider === null || model === null)) {
    return "--effort requires --provider and --model on T3 Code";
  }

  return undefined;
}
