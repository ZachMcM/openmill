import { readFile } from "node:fs/promises";
import * as p from "@clack/prompts";
import {
  PROMPT_KINDS,
  resolvePaths,
  resolvePrompt,
  type PromptKind,
  type PromptSource,
} from "@openmill/core";
import { readConfig, writePromptOverride } from "@openmill/server/config";
import { Argument, Command } from "commander";
import pc from "picocolors";
import {
  pickScope,
  repoPath,
  resolveGitRoot,
  scopeRepo,
  type RepoOption,
  type Scope,
} from "../lib/config-prompts.ts";
import { editInEditor } from "../lib/editor.ts";
import { readStdin } from "../lib/system.ts";
import { answer, isInteractive } from "../lib/ui.ts";

const SOURCE_LABELS: Record<PromptSource, string> = {
  default: "default",
  global: "global override",
  repo: "repo override",
};

function kindArgument(name = "<kind>"): Argument {
  return new Argument(name).choices(PROMPT_KINDS);
}

async function promptText(text: string | undefined, file: string | undefined): Promise<string> {
  if (file !== undefined) {
    return readFile(file, "utf8");
  }

  if (text === "-") {
    return readStdin();
  }

  if (text === undefined) {
    throw new Error("pass the prompt text, --file <path>, or - to read stdin");
  }

  return text;
}

interface PromptView {
  kind: PromptKind;
  text: string;
  source: PromptSource;
}

async function getPrompt(kind: PromptKind, repo: string | undefined): Promise<PromptView> {
  const [config, root] = await Promise.all([
    readConfig(resolvePaths().config),
    repo === undefined ? undefined : resolveGitRoot(repo),
  ]);

  return { kind, ...resolvePrompt(config, kind, root) };
}

async function setPrompt(
  kind: PromptKind,
  value: string | undefined,
  repo: string | undefined,
): Promise<PromptView> {
  if (value !== undefined && value.trim() === "") {
    throw new Error("prompt must not be empty");
  }

  const root = repo === undefined ? undefined : await resolveGitRoot(repo);
  const config = await writePromptOverride(resolvePaths().config, kind, value, root);

  return { kind, ...resolvePrompt(config, kind, root) };
}

async function fetchPrompts(scope: Scope): Promise<PromptView[]> {
  const repo = scopeRepo(scope);
  const [config, root] = await Promise.all([
    readConfig(resolvePaths().config),
    repo === undefined ? undefined : resolveGitRoot(repo),
  ]);

  return PROMPT_KINDS.map((kind) => ({ kind, ...resolvePrompt(config, kind, root) }));
}

async function selectPrompt(message: string, prompts: PromptView[]): Promise<PromptView> {
  return answer(
    await p.select({
      message,
      options: prompts.map((prompt) => ({
        value: prompt,
        label: prompt.kind,
        hint: SOURCE_LABELS[prompt.source],
      })),
    }),
  );
}

async function editPrompt(scope: Scope, kind?: PromptKind): Promise<void> {
  const current =
    kind === undefined
      ? await selectPrompt("Which prompt?", await fetchPrompts(scope))
      : await getPrompt(kind, scopeRepo(scope));
  const value = await editInEditor(current.text, `${current.kind}-prompt.md`);

  if (value === undefined) {
    p.log.info("No changes");

    return;
  }

  const result = await setPrompt(current.kind, value, scopeRepo(scope));

  p.outro(summary(result));
}

async function resetPrompt(scope: Scope): Promise<void> {
  const overridden = (await fetchPrompts(scope)).filter((prompt) => prompt.source === scope.scope);

  if (overridden.length === 0) {
    p.log.info("No prompt overrides to reset");

    return;
  }

  const { kind } = await selectPrompt("Which override should be removed?", overridden);
  const result = await setPrompt(kind, undefined, scopeRepo(scope));

  p.outro(summary(result));
}

async function interactive(
  repo: string | undefined,
  run: (scope: Scope) => Promise<void>,
): Promise<void> {
  p.intro(pc.inverse(" openmill prompt "));
  await run(await pickScope(repo, "Which prompts?"));
}

function summary({ kind, source }: { kind: PromptKind; source: PromptSource }): string {
  return `${kind} prompt: ${SOURCE_LABELS[source]}`;
}

function report(prompt: { kind: PromptKind; source: PromptSource }): void {
  console.error(pc.dim(summary(prompt)));
}

export function promptCommand(): Command {
  const prompt = new Command("prompt")
    .description("show or change the workflow instructions sent to agents")
    .option("--repo <path>", "use this repo's prompts instead of the global ones")
    .configureHelp({ showGlobalOptions: true })
    .action(async (options: RepoOption) => {
      if (!isInteractive()) {
        prompt.help({ error: true });
      }

      await interactive(options.repo, (scope) => editPrompt(scope));
    });

  prompt
    .command("show")
    .description("print the prompt that applies, and whether it is overridden")
    .addArgument(kindArgument("[kind]").default("feature"))
    .action(async (kind: PromptKind, _options: unknown, command: Command) => {
      const result = await getPrompt(kind, repoPath(command.optsWithGlobals()));

      report(result);
      console.log(result.text);
    });

  prompt
    .command("set")
    .description("override a prompt from text, a file, or stdin")
    .addArgument(kindArgument())
    .argument("[text]", "the prompt, or - to read stdin")
    .option("--file <path>", "read the prompt from a file")
    .action(
      async (kind: PromptKind, text: string | undefined, _options: unknown, command: Command) => {
        const options = command.optsWithGlobals<RepoOption & { file?: string }>();
        const value = await promptText(text, options.file);
        const result = await setPrompt(kind, value, repoPath(options));

        report(result);
      },
    );

  prompt
    .command("edit")
    .description("edit a prompt in $VISUAL or $EDITOR")
    .addArgument(kindArgument("[kind]"))
    .action(async (kind: PromptKind | undefined, _options: unknown, command: Command) => {
      if (!isInteractive()) {
        throw new Error(
          "prompt edit needs a terminal; use openmill prompt set <kind> --file <path>, or - to read stdin",
        );
      }

      await interactive(command.optsWithGlobals<RepoOption>().repo, (scope) =>
        editPrompt(scope, kind),
      );
    });

  prompt
    .command("reset")
    .description("remove an override so the next level applies")
    .addArgument(kindArgument("[kind]"))
    .action(async (kind: PromptKind | undefined, _options: unknown, command: Command) => {
      const options = command.optsWithGlobals<RepoOption>();

      if (kind !== undefined) {
        const result = await setPrompt(kind, undefined, repoPath(options));

        report(result);

        return;
      }

      if (!isInteractive()) {
        throw new Error("usage: openmill prompt reset <kind> [--repo <path>]");
      }

      await interactive(options.repo, resetPrompt);
    });

  return prompt;
}
