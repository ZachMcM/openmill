import { readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename } from "node:path";
import { z } from "zod";
import { errorDetail, exec } from "../../sys/exec.ts";
import { isNotFound, type Rex, type RexCallOptions } from "./cli.ts";

const SESSION_LABEL = "openmill";
const APP_BUNDLE_ID = "com.superlogical.rex";

const WINDOW_LIMIT = /maximum of (\d+) windows/;

const sessionsSchema = z.object({
  sessions: z.array(z.object({ session_id: z.string(), label: z.string().nullish() })),
});

const windowsSchema = z.object({
  windows: z.array(z.object({ window_id: z.string(), label: z.string().nullish() })),
});

const blockSchema = z.object({
  session_id: z.string(),
  block: z.object({ window_id: z.string() }),
});

const newSessionSchema = z.object({
  session_id: z.string(),
  initial_windows: z.tuple([z.object({ block_ids: z.tuple([z.string()]) })]),
});

const newWindowSchema = z.object({ block_ids: z.tuple([z.string()]) });

interface Tab {
  repoPath: string;
  worktreePath: string;
  jobId: string;
  isCurrent: () => boolean;
}

export interface Tabs {
  // Resolves to undefined when isCurrent turns false before the tab opens.
  open(tab: Tab, command: string[]): Promise<string | undefined>;
  // Returns where to find the tab.
  focus(blockId: string): Promise<string>;
  close(blockId: string): Promise<void>;
}

export function createTabs(rex: Rex["call"], sessionFile: string): Tabs {
  let opening: Promise<unknown> = Promise.resolve();

  async function rexJson<T>(
    schema: z.ZodType<T>,
    args: string[],
    options?: RexCallOptions,
  ): Promise<T> {
    return schema.parse(JSON.parse(await rex(args, options)));
  }

  async function close(blockId: string): Promise<void> {
    await rex(["block", "close", blockId]).catch((error: unknown) => {
      if (!isNotFound(error)) {
        throw error;
      }
    });
  }

  // Agents can rename the session they run in, so it is remembered by ID.
  async function findSession(): Promise<string | undefined> {
    const { sessions } = await rexJson(sessionsSchema, ["ls", "--json"], { startServer: true });
    const stored = (await readFile(sessionFile, "utf8").catch(() => "")).trim();
    const found =
      sessions.find((session) => session.session_id === stored) ??
      sessions.find((session) => session.label === SESSION_LABEL);

    return found?.session_id;
  }

  async function openWindow(session: string, label: string, terminal: string[]): Promise<string> {
    const args = ["window", "new", "-s", session, label, "--focus=false", ...terminal];
    const created = await rexJson(newWindowSchema, args).catch((error: unknown) => {
      const limit = WINDOW_LIMIT.exec(errorDetail(error))?.[1];

      throw limit
        ? new Error(
            `the ${SESSION_LABEL} Rex session is full at ${limit} windows; run \`openmill prune\` to close finished jobs`,
            { cause: error },
          )
        : error;
    });

    return created.block_ids[0];
  }

  async function openBlock(label: string, cwd: string, command: string[]): Promise<string> {
    const terminal = ["--cwd", cwd, "--json", "--", ...command];
    const session = await findSession();

    if (session) {
      await writeFile(sessionFile, session);

      return openWindow(session, label, terminal);
    }

    const created = await rexJson(newSessionSchema, [
      "new",
      SESSION_LABEL,
      "--window",
      label,
      ...terminal,
    ]);
    const [blockId] = created.initial_windows[0].block_ids;

    try {
      await writeFile(sessionFile, created.session_id);
    } catch (error) {
      await close(blockId);
      throw error;
    }

    return blockId;
  }

  // Jobs open one at a time so two can't both create the session.
  function whenIdle<T>(task: () => Promise<T>): Promise<T> {
    const next = opening.catch(() => {}).then(task);

    opening = next;

    return next;
  }

  function open(
    { repoPath, worktreePath, jobId, isCurrent }: Tab,
    command: string[],
  ): Promise<string | undefined> {
    return whenIdle(async () => {
      if (!isCurrent()) {
        return undefined;
      }

      const blockId = await openBlock(`${basename(repoPath)}/${jobId}`, worktreePath, command);

      if (!isCurrent()) {
        await close(blockId);

        return undefined;
      }

      return blockId;
    });
  }

  async function focus(blockId: string): Promise<string> {
    await rex(["focus", blockId]);

    const hint = await describeTab(blockId);

    if (process.platform === "darwin") {
      await exec("open", ["-b", APP_BUNDLE_ID], homedir()).catch(() => {});
    }

    return hint;
  }

  async function describeTab(blockId: string): Promise<string> {
    const { session_id: sessionId, block } = await rexJson(blockSchema, [
      "block",
      "inspect",
      blockId,
      "--json",
    ]);
    const [{ sessions }, { windows }] = await Promise.all([
      rexJson(sessionsSchema, ["ls", "--json"]),
      rexJson(windowsSchema, ["window", "ls", "-s", sessionId, "--json"]),
    ]);
    const session = sessions.find((entry) => entry.session_id === sessionId);
    const window = windows.find((entry) => entry.window_id === block.window_id);

    return `Rex session "${session?.label ?? sessionId}", tab "${window?.label ?? block.window_id}"`;
  }

  return { open, focus, close };
}
