import { setTimeout as sleep } from "node:timers/promises";
import type { SessionState } from "../types.ts";

// How long an agent has to report its first status. It took under 3 seconds in tests.
const START_WAIT_MS = 15_000;
const POLL_MS = 250;

// How long an agent has to start a turn after an Enter before it gets another one.
const RETRY_MS = 1_000;

type Inspect = () => Promise<SessionState | "gone" | "restoring">;

interface SubmitInput {
  inspect: Inspect;
  pressEnter: () => Promise<unknown>;
  isCurrent: () => boolean;
}

// Returns false when the agent exited before it reported a status.
export async function hasStarted(inspect: Inspect): Promise<boolean> {
  const deadline = Date.now() + START_WAIT_MS;

  while (Date.now() < deadline) {
    const found = await inspect().catch(() => undefined);

    if (found === "gone") {
      return false;
    }

    if (typeof found === "object" && found.statusUpdatedAt) {
      return true;
    }

    await sleep(POLL_MS);
  }

  return true;
}

// Sends the prompt an agent was opened with. An Enter can come before the agent can take it, so this
// repeats it until the status changes. If it never does, the turn settles without any work and the
// job asks for input, with the prompt still in the tab.
export async function submitPrompt({ inspect, pressEnter, isCurrent }: SubmitInput): Promise<void> {
  const deadline = Date.now() + START_WAIT_MS;
  let openedAt: number | undefined;

  while (Date.now() < deadline && isCurrent()) {
    const found = await inspect().catch(() => undefined);

    if (found === "gone") {
      return;
    }

    const session = typeof found === "object" ? found : undefined;
    const updatedAt = session?.statusUpdatedAt?.getTime();

    if (!session || updatedAt === undefined) {
      await sleep(POLL_MS);
      continue;
    }

    openedAt ??= updatedAt;

    // Another Enter could answer a question, or send a prompt again that the agent gave back.
    if (session.status === "running" || updatedAt !== openedAt) {
      return;
    }

    // The job can be cancelled while its status is read.
    if (isCurrent()) {
      await pressEnter();
      await sleep(RETRY_MS);
    }
  }
}
