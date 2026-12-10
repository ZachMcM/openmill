import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInherited } from "./system.ts";

export function parseCommand(command: string): string[] {
  return [...command.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map(
    ([, double, single, bare]) => double ?? single ?? bare ?? "",
  );
}

export function resolveEditor(env: NodeJS.ProcessEnv = process.env): {
  command: string;
  args: string[];
} {
  const [command, ...args] = parseCommand(env.VISUAL?.trim() || env.EDITOR || "");

  return command === undefined
    ? { command: process.platform === "win32" ? "notepad" : "vi", args: [] }
    : { command, args };
}

export async function editInEditor(
  initialContent: string,
  filename: string,
): Promise<string | undefined> {
  const dir = await mkdtemp(join(tmpdir(), "openmill-prompt-"));
  const file = join(dir, filename);

  try {
    await writeFile(file, initialContent, { mode: 0o600 });

    const { command, args } = resolveEditor();
    const code = await runInherited(command, [...args, file]);

    if (code !== 0) {
      throw new Error(`editor exited with code ${code}`);
    }

    const content = await readFile(file, "utf8");

    if (content.trimEnd() === initialContent.trimEnd()) {
      return undefined;
    }

    if (content.trim() === "") {
      throw new Error("the prompt is empty, so nothing was saved");
    }

    return content;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
