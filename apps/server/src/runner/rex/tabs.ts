import { readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename } from "node:path";
import { z } from "zod";
import { errorDetail, exec } from "../../sys/exec.ts";
import { isNotFound, type Rex, type RexCallOptions } from "./cli.ts";

const SESSION_LABEL = "openmill";
const APP_BUNDLE_ID = "com.superlogical.rex";

// Rex rejects a tab name with more code points than this, and GitHub allows longer titles.
const MAX_LABEL_LENGTH = 128;

const WINDOW_LIMIT = /maximum of (\d+) windows/;

const sessionsSchema = z.object({
  sessions: z.array(z.object({ session_id: z.string(), label: z.string().nullish() })),
});

const windowsSchema = z.object({
  windows: z.array(
    z.object({
      window_id: z.string(),
      label: z.string().nullish(),
      layers: z.array(z.object({ blocks: z.array(z.object({ block_id: z.string() })) })),
    }),
  ),
});

const blockSchema = z.object({
  session_id: z.string(),
  block: z.object({ block_id: z.string(), window_id: z.string() }),
});

const newSessionSchema = z.object({
  session_id: z.string(),
  initial_windows: z.tuple([z.object({ block_ids: z.tuple([z.string()]) })]),
});

const newWindowSchema = z.object({ block_ids: z.tuple([z.string()]) });

interface TabName {
  repoPath: string;
  jobId: string;
  prLabel: string | null;
}

interface Tab extends TabName {
  callerSessionId: string | null;
  worktreePath: string;
  isCurrent: () => boolean;
}

export interface Tabs {
  callerSessionId(blockId: string | undefined): Promise<string | null>;
  // Resolves to undefined when isCurrent turns false before the tab opens.
  open(tab: Tab, command: string[]): Promise<string | undefined>;
  // Lists the blocks of every tab that open could have created under this name.
  find(tab: TabName & Pick<Tab, "callerSessionId">): Promise<string[]>;
  // Returns where to find the tab.
  focus(blockId: string): Promise<string>;
  // Renames the tab the block is in, never its session.
  rename(blockId: string, label: string): Promise<void>;
  close(blockId: string): Promise<void>;
}

export function fitLabel(label: string): string {
  const characters = [...label];

  return characters.length > MAX_LABEL_LENGTH
    ? `${characters.slice(0, MAX_LABEL_LENGTH - 1).join("")}…`
    : label;
}

function defaultLabel({ repoPath, jobId }: TabName): string {
  return fitLabel(`${basename(repoPath)}/${jobId}`);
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

  function inspectBlock(blockId: string) {
    return rexJson(blockSchema, ["block", "inspect", "--json", "--", blockId]);
  }

  async function callerSessionId(blockId: string | undefined): Promise<string | null> {
    if (!blockId) {
      return null;
    }

    // Rex also accepts labels and ID suffixes. Only trust the exact pane on this server.
    const found = await inspectBlock(blockId).catch(() => undefined);

    return found?.block.block_id === blockId ? found.session_id : null;
  }

  async function findSharedSession(): Promise<string | undefined> {
    const { sessions } = await rexJson(sessionsSchema, ["ls", "--json"], { startServer: true });
    const stored = (await readFile(sessionFile, "utf8").catch(() => "")).trim();
    const found =
      sessions.find((session) => session.session_id === stored) ??
      sessions.find((session) => session.label === SESSION_LABEL);

    return found?.session_id;
  }

  async function openWindow(session: string, label: string, terminal: string[]): Promise<string> {
    const args = ["window", "new", "-s", session, label, "--focus=false", ...terminal];
    const created = await rexJson(newWindowSchema, args, { startServer: true }).catch(
      (error: unknown) => {
        const limit = WINDOW_LIMIT.exec(errorDetail(error))?.[1];

        throw limit
          ? new Error(
              `The Rex session is full at ${limit} windows. Close a tab in ${session} and try again.`,
              { cause: error },
            )
          : error;
      },
    );

    return created.block_ids[0];
  }

  async function openBlock(tab: Tab, command: string[]): Promise<string> {
    const label = tab.prLabel ? fitLabel(tab.prLabel) : defaultLabel(tab);
    const terminal = ["--cwd", tab.worktreePath, "--json", "--", ...command];

    if (tab.callerSessionId) {
      try {
        return await openWindow(tab.callerSessionId, label, terminal);
      } catch (error) {
        if (!isNotFound(error)) {
          throw error;
        }
      }
    }

    const session = await findSharedSession();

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

  function open(tab: Tab, command: string[]): Promise<string | undefined> {
    return whenIdle(async () => {
      if (!tab.isCurrent()) {
        return undefined;
      }

      const blockId = await openBlock(tab, command);

      if (!tab.isCurrent()) {
        await close(blockId);

        return undefined;
      }

      return blockId;
    });
  }

  async function listWindows(session: string) {
    const { windows } = await rexJson(windowsSchema, ["window", "ls", "-s", session, "--json"]);

    return windows;
  }

  async function find(tab: TabName & Pick<Tab, "callerSessionId">): Promise<string[]> {
    const labels = [defaultLabel(tab), ...(tab.prLabel ? [fitLabel(tab.prLabel)] : [])];
    const sessions = new Set([await findSharedSession(), tab.callerSessionId]);
    const blocks: string[] = [];

    for (const session of sessions) {
      if (!session) {
        continue;
      }

      const windows = await listWindows(session).catch((error: unknown) => {
        if (isNotFound(error)) {
          return [];
        }

        throw error;
      });

      blocks.push(
        ...windows
          .filter(({ label }) => label && labels.includes(label))
          .flatMap(({ layers }) => layers.flatMap((layer) => layer.blocks))
          .map((block) => block.block_id),
      );
    }

    return blocks;
  }

  async function focus(blockId: string): Promise<string> {
    await rex(["focus", blockId]);

    const hint = await describeTab(blockId);

    if (process.platform === "darwin") {
      await exec("open", ["-b", APP_BUNDLE_ID], homedir()).catch(() => {});
    }

    return hint;
  }

  async function rename(blockId: string, label: string): Promise<void> {
    const { session_id: sessionId, block } = await inspectBlock(blockId);

    await rex(["window", "rename", "-s", sessionId, "--", block.window_id, fitLabel(label)]);
  }

  async function describeTab(blockId: string): Promise<string> {
    const { session_id: sessionId, block } = await inspectBlock(blockId);
    const [{ sessions }, windows] = await Promise.all([
      rexJson(sessionsSchema, ["ls", "--json"]),
      listWindows(sessionId),
    ]);
    const session = sessions.find((entry) => entry.session_id === sessionId);
    const window = windows.find((entry) => entry.window_id === block.window_id);

    return `Rex session "${session?.label ?? sessionId}", tab "${window?.label ?? block.window_id}"`;
  }

  return { callerSessionId, open, find, focus, rename, close };
}
