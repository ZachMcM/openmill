import { AGENTS, type Config, type ParsedValue, type RunnerName } from "@openmill/core";
import { agentSettingsError, isAgent, unsupportedAgent } from "../runner/rex/agents.ts";

export interface RunnerSettings {
  runner: RunnerName;
  provider: string | null;
  model: string | null;
  effort: string | null;
}

export function resolveRunnerSettings(
  config: Config,
  settings: RunnerSettings,
): ParsedValue<RunnerSettings> {
  if (settings.runner === "t3") {
    const error = modelOverrideError(settings.provider, settings.model, settings.effort);

    return error ? { ok: false, error } : { ok: true, value: settings };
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

  const error = agentSettingsError(provider, settings);

  return error ? { ok: false, error } : { ok: true, value: { ...settings, provider } };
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
