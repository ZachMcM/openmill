import { readFile, writeFile } from "node:fs/promises";
import { basename } from "node:path";
import { z } from "zod";
import { errorDetail } from "../../sys/exec.ts";
import { isNotFound, type Rex, type RexCallOptions } from "./cli.ts";

const SESSION_LABEL = "openmill";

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

export interface OpenedTab {
  blockId: string;
  sessionLabel: string;
}

export interface Tabs {
  callerSessionId(blockId: string | undefined): Promise<string | null>;
  // Resolves to undefined when isCurrent turns false before the tab opens.
  open(tab: Tab, command: string[]): Promise<OpenedTab | undefined>;
  // Lists the blocks of every tab that open could have created under this name.
  find(tab: TabName & Pick<Tab, "callerSessionId">): Promise<string[]>;
  // Renames the tab the block is in, never its session, and returns the updated label.
  rename(blockId: string, label: string): Promise<string>;
  // Formats a human-readable location label for the block's session and tab.
  describeTab(blockId: string): Promise<string>;
  // Makes the block's tab the active one in its session. Returns false if the block is gone.
  focus(blockId: string): Promise<boolean>;
  close(blockId: string): Promise<void>;
}

function formatSessionLabel(session: string, tab: string): string {
  return `${session} / ${tab}`;
}

function nonEmpty(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim();

  return trimmed ? trimmed : undefined;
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

  async function sessionName(sessionId: string): Promise<string> {
    const { sessions } = await rexJson(sessionsSchema, ["ls", "--json"]).catch(() => ({
      sessions: [],
    }));
    const session = sessions.find((entry) => entry.session_id === sessionId);

    return nonEmpty(session?.label) ?? sessionId;
  }

  async function findSharedSession(): Promise<{ sessionId: string; label: string } | undefined> {
    const { sessions } = await rexJson(sessionsSchema, ["ls", "--json"], { startServer: true });
    const stored = (await readFile(sessionFile, "utf8").catch(() => "")).trim();
    const found =
      sessions.find((session) => session.session_id === stored) ??
      sessions.find((session) => session.label === SESSION_LABEL);

    return found
      ? { sessionId: found.session_id, label: nonEmpty(found.label) ?? found.session_id }
      : undefined;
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

  async function openBlock(tab: Tab, command: string[]): Promise<OpenedTab> {
    const label = tab.prLabel ? fitLabel(tab.prLabel) : defaultLabel(tab);
    const terminal = ["--cwd", tab.worktreePath, "--json", "--", ...command];

    if (tab.callerSessionId) {
      try {
        const session = await sessionName(tab.callerSessionId);
        const blockId = await openWindow(tab.callerSessionId, label, terminal);

        return {
          blockId,
          sessionLabel: formatSessionLabel(session, label),
        };
      } catch (error) {
        if (!isNotFound(error)) {
          throw error;
        }
      }
    }

    const session = await findSharedSession();

    if (session) {
      await writeFile(sessionFile, session.sessionId);

      return {
        blockId: await openWindow(session.sessionId, label, terminal),
        sessionLabel: formatSessionLabel(session.label, label),
      };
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

    return { blockId, sessionLabel: formatSessionLabel(SESSION_LABEL, label) };
  }

  // Jobs open one at a time so two can't both create the session.
  function whenIdle<T>(task: () => Promise<T>): Promise<T> {
    const next = opening.catch(() => {}).then(task);

    opening = next;

    return next;
  }

  function open(tab: Tab, command: string[]): Promise<OpenedTab | undefined> {
    return whenIdle(async () => {
      if (!tab.isCurrent()) {
        return undefined;
      }

      const opened = await openBlock(tab, command);

      if (!tab.isCurrent()) {
        await close(opened.blockId);

        return undefined;
      }

      return opened;
    });
  }

  async function listWindows(session: string) {
    const { windows } = await rexJson(windowsSchema, ["window", "ls", "-s", session, "--json"]);

    return windows;
  }

  async function find(tab: TabName & Pick<Tab, "callerSessionId">): Promise<string[]> {
    const labels = [defaultLabel(tab), ...(tab.prLabel ? [fitLabel(tab.prLabel)] : [])];
    const shared = await findSharedSession();
    const sessions = new Set([shared?.sessionId, tab.callerSessionId]);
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

  async function rename(blockId: string, label: string): Promise<string> {
    const { session_id: sessionId, block } = await inspectBlock(blockId);
    const fitted = fitLabel(label);

    await rex(["window", "rename", "-s", sessionId, "--", block.window_id, fitted]);

    return formatSessionLabel(await sessionName(sessionId), fitted);
  }

  async function describeTab(blockId: string): Promise<string> {
    const { session_id: sessionId, block } = await inspectBlock(blockId);
    const [{ sessions }, windows] = await Promise.all([
      rexJson(sessionsSchema, ["ls", "--json"]),
      listWindows(sessionId),
    ]);
    const session = sessions.find((entry) => entry.session_id === sessionId);
    const window = windows.find((entry) => entry.window_id === block.window_id);

    return formatSessionLabel(
      nonEmpty(session?.label) ?? sessionId,
      nonEmpty(window?.label) ?? block.window_id,
    );
  }

  async function focus(blockId: string): Promise<boolean> {
    try {
      const { session_id: sessionId } = await inspectBlock(blockId);

      await rex(["focus", "-s", sessionId, "--", blockId]);

      return true;
    } catch (error) {
      if (isNotFound(error)) {
        return false;
      }

      throw error;
    }
  }

  return { callerSessionId, open, find, rename, describeTab, focus, close };
}
