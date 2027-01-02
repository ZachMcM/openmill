import {
  resolveExecution,
  type ExecutionOverrides,
  type ExecutionSettings,
  type RunnerConfigs,
  runnerDescriptor,
  type ParsedValue,
} from "@openmill/core";
import { runnerFor, type Runners } from "../runner/types.ts";

// Resolves a new job's settings and checks that its runner can use them.
export function resolveRunnerSettings(
  runners: Runners,
  base: ExecutionSettings & { runners?: RunnerConfigs },
  layers: readonly ExecutionOverrides[],
): ParsedValue<ExecutionSettings> {
  const settings = resolveExecution(base, ...layers);

  if (!runnerDescriptor(settings.runner).agents && settings.agent !== null)
    return { ok: false, error: settings.runner + " does not accept an agent" };

  const error = runnerFor(runners, settings).validateSettings(settings);

  return error === undefined ? { ok: true, value: settings } : { ok: false, error };
}
