import {
  runnerDescriptor,
  parseRunnerValue,
  RUNNER_LABELS,
  RUNNERS,
  resolveExecution,
  resolvePaths,
  type RunnerName,
} from "@openmill/core";
import { configSnapshot, readConfigSnapshot } from "../lib/config-prompts.ts";
import { writeRunnerSettings } from "@openmill/worker/config";
import { Argument, Command } from "commander";
import { formatFields } from "../lib/output.ts";
import { pickAgent, pickRunner, selectAgent, todoReminder, type Picked } from "../lib/runners.ts";
import { reportRemoved, settingFields, warnProblem } from "../lib/settings.ts";
import { isInteractive, warn } from "../lib/ui.ts";

interface RunnerOptions {
  repo?: string;
  agent?: string;
}

async function switchRunner(requested: RunnerName, options: RunnerOptions): Promise<void> {
  const interactive = isInteractive();
  const pickedRunner = await pickRunner(requested, interactive);
  const runner = pickedRunner.value;
  const configPath = resolvePaths().config;
  const before = await readConfigSnapshot(options.repo, runner);
  const current = resolveExecution(before.repo?.resolved ?? before.config, { runner });
  let pickedAgent: Picked<string> | undefined;
  const { agents, requiresAgent, label } = runnerDescriptor(runner);
  let choice = current.agent;

  if (options.agent !== undefined) {
    const parsed = parseRunnerValue(runner, "agent", options.agent);

    if (!parsed.ok) throw new Error(parsed.error);

    choice = parsed.value;
  }

  if (agents && !choice && requiresAgent) {
    if (!interactive)
      throw new Error(label + " needs an agent, pass --agent <" + agents.join("|") + ">");

    choice = await selectAgent(runner);
  }

  if (choice) pickedAgent = await pickAgent(runner, choice, interactive);

  const agent = pickedAgent?.value;
  const fields =
    agent && (options.agent !== undefined || agent !== current.agent)
      ? { runner, agent }
      : { runner };
  const config = await writeRunnerSettings(configPath, fields, before.repo?.path);
  const after = configSnapshot(config, before.repo?.path);

  console.log(`new jobs run in ${RUNNER_LABELS[runner]}${agent ? ` with ${agent}` : ""}`);
  reportRemoved(before, after, "agent");

  const reminder = todoReminder(pickedRunner, pickedAgent);

  if (reminder) {
    warn(reminder);
  }

  warnProblem(resolveExecution(after.repo?.resolved ?? config), !!after.repo);
}

export function runnerCommand(): Command {
  return new Command("runner")
    .description("show or change where new jobs run")
    .addArgument(new Argument("[runner]", "where new jobs run").choices(RUNNERS))
    .option("--repo <path>", "show or set this repo's default runner")
    .option("--agent <name>", "default agent for this runner")
    .action(async (runner: RunnerName | undefined, options: RunnerOptions) => {
      if (options.agent !== undefined && !runner) throw new Error("--agent requires a runner name");

      if (runner) {
        await switchRunner(runner, options);

        return;
      }

      const snapshot = await readConfigSnapshot(options.repo);
      const config = snapshot.repo?.resolved ?? snapshot.config;

      console.log(formatFields(settingFields(resolveExecution(config))));

      for (const name of RUNNERS) {
        if (name !== config.runner && config.runners[name])
          console.log(
            "\n" + formatFields(settingFields(resolveExecution(config, { runner: name }))),
          );
      }

      warnProblem(resolveExecution(config), !!snapshot.repo);
    });
}
