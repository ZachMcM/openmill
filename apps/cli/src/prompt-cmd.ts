import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { PROMPT_KINDS, type PromptKind, type PromptSource } from "@openmill/core";
import { Argument, Command } from "commander";
import pc from "picocolors";
import { connect } from "./connect.ts";
import { unwrap } from "./output.ts";
import { readStdin } from "./system.ts";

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

function kindArgument(): Argument {
  return new Argument("<kind>").choices(PROMPT_KINDS);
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

function report({ kind, source }: { kind: PromptKind; source: PromptSource }): void {
  console.error(pc.dim(`${kind} prompt: ${SOURCE_LABELS[source]}`));
}

export function promptCommand(): Command {
  const prompt = new Command("prompt").description(
    "show or change the workflow instructions sent to agents",
  );

  prompt
    .command("show")
    .description("print the prompt that applies, and whether it is overridden")
    .addArgument(new Argument("[kind]").choices(PROMPT_KINDS).default("feature"))
    .option("--repo <path>", "show the prompt for this repo")
    .action(async (kind: PromptKind, options: RepoOption) => {
      const result = await unwrap(
        (await connect()).prompts[":kind"].$get({ param: { kind }, query: repoQuery(options) }),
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
    .option("--repo <path>", "override it only for this repo")
    .action(
      async (
        kind: PromptKind,
        text: string | undefined,
        options: RepoOption & { file?: string },
      ) => {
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
    .command("reset")
    .description("remove an override so the next level applies")
    .addArgument(kindArgument())
    .option("--repo <path>", "reset only this repo's override")
    .action(async (kind: PromptKind, options: RepoOption) => {
      const result = await unwrap(
        (await connect()).prompts[":kind"].$delete({ param: { kind }, query: repoQuery(options) }),
      );

      report(result);
    });

  return prompt;
}
