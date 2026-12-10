import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import * as p from "@clack/prompts";
import { PROMPT_KINDS, type PromptKind, type PromptSource } from "@openmill/core";
import type { Client } from "@openmill/server/client";
import { Argument, Command } from "commander";
import pc from "picocolors";
import { pickScope, scopeQuery, type Scope } from "./config-prompts.ts";
import { connect } from "./connect.ts";
import { editInEditor } from "./editor.ts";
import { unwrap } from "./output.ts";
import { readStdin } from "./system.ts";
import { answer, isInteractive } from "./ui.ts";

const SOURCE_LABELS: Record<PromptSource, string> = {
  default: "default",
  global: "global override",
  repo: "repo override",
};

interface RepoOption {
  repo?: string;
}

export function repoQuery({ repo }: RepoOption): { repo?: string } {
  return { repo: repo === undefined ? undefined : resolve(repo) };
}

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

function fetchPrompt(client: Client, kind: PromptKind, scope: Scope) {
  return unwrap(client.prompts[":kind"].$get({ param: { kind }, query: scopeQuery(scope) }));
}

type Prompt = Awaited<ReturnType<typeof fetchPrompt>>;

function fetchPrompts(client: Client, scope: Scope): Promise<Prompt[]> {
  return Promise.all(PROMPT_KINDS.map((kind) => fetchPrompt(client, kind, scope)));
}

async function selectPrompt(message: string, prompts: Prompt[]): Promise<Prompt> {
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

async function editPrompt(client: Client, scope: Scope, kind?: PromptKind): Promise<void> {
  const current =
    kind === undefined
      ? await selectPrompt("Which prompt?", await fetchPrompts(client, scope))
      : await fetchPrompt(client, kind, scope);
  const value = await editInEditor(current.text, `${current.kind}-prompt.md`);

  if (value === undefined) {
    p.log.info("No changes");

    return;
  }

  const result = await unwrap(
    client.prompts[":kind"].$put({
      param: { kind: current.kind },
      query: scopeQuery(scope),
      json: { value },
    }),
  );

  p.outro(summary(result));
}

async function resetPrompt(client: Client, scope: Scope): Promise<void> {
  const overridden = (await fetchPrompts(client, scope)).filter(
    (prompt) => prompt.source === scope.scope,
  );

  if (overridden.length === 0) {
    p.log.info("No prompt overrides to reset");

    return;
  }

  const { kind } = await selectPrompt("Which override should be removed?", overridden);
  const result = await unwrap(
    client.prompts[":kind"].$delete({ param: { kind }, query: scopeQuery(scope) }),
  );

  p.outro(summary(result));
}

async function interactive(
  repo: string | undefined,
  run: (client: Client, scope: Scope) => Promise<void>,
): Promise<void> {
  const client = await connect();

  p.intro(pc.inverse(" openmill prompt "));
  await run(client, await pickScope(repo, "Which prompts?"));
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

      await interactive(options.repo, (client, scope) => editPrompt(client, scope));
    });

  prompt
    .command("show")
    .description("print the prompt that applies, and whether it is overridden")
    .addArgument(kindArgument("[kind]").default("feature"))
    .action(async (kind: PromptKind, _options: unknown, command: Command) => {
      const result = await unwrap(
        (await connect()).prompts[":kind"].$get({
          param: { kind },
          query: repoQuery(command.optsWithGlobals()),
        }),
      );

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
        const result = await unwrap(
          (await connect()).prompts[":kind"].$put({
            param: { kind },
            query: repoQuery(options),
            json: { value },
          }),
        );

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

      await interactive(command.optsWithGlobals<RepoOption>().repo, (client, scope) =>
        editPrompt(client, scope, kind),
      );
    });

  prompt
    .command("reset")
    .description("remove an override so the next level applies")
    .addArgument(kindArgument("[kind]"))
    .action(async (kind: PromptKind | undefined, _options: unknown, command: Command) => {
      const options = command.optsWithGlobals<RepoOption>();

      if (kind !== undefined) {
        const result = await unwrap(
          (await connect()).prompts[":kind"].$delete({
            param: { kind },
            query: repoQuery(options),
          }),
        );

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
