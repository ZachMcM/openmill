import { readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

export const ANTIGRAVITY_DIR = join(homedir(), ".gemini", "antigravity-cli");

const settingsSchema = z.object({ trustedWorkspaces: z.array(z.string()).nullish() });
const conversationsSchema = z.record(z.string(), z.string());

async function readData<T>(schema: z.ZodType<T>, ...path: string[]): Promise<T | undefined> {
  const file = join(ANTIGRAVITY_DIR, ...path);

  try {
    return schema.parse(JSON.parse(await readFile(file, "utf8")));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return undefined;
    }

    throw new Error(`reading Antigravity's ${file} failed: ${String(error)}`, { cause: error });
  }
}

// Antigravity can't be given a conversation ID at launch, and `agy --continue` falls back to
// conversations from parent folders, so the ID comes from its record of each folder's last one.
export async function findAntigravityConversation(
  worktreePath: string,
): Promise<string | undefined> {
  const conversations = await readData(conversationsSchema, "cache", "last_conversations.json");

  return conversations?.[worktreePath] ?? conversations?.[await realpath(worktreePath)];
}

// Antigravity trusts exact folders, so it would ask again in every job's new worktree.
export async function isTrustedByAntigravity(repoPath: string): Promise<boolean> {
  const settings = await readData(settingsSchema, "settings.json");

  return settings?.trustedWorkspaces?.includes(repoPath) ?? false;
}
