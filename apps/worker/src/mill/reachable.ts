import { setTimeout as sleep } from "node:timers/promises";
import { isConnectionError } from "@openmill/server/client";
import type { MillDeps } from "./context.ts";

// Repeats a state change until the server can be reached again. During a launch an agent may already
// be running, so giving up would leave it untracked. Once the worker is closing it throws instead,
// and the next worker recovers the launch.
export async function whenReachable<T>(
  { state }: Pick<MillDeps, "state">,
  change: () => Promise<T>,
  retryMs = 1_000,
): Promise<T> {
  while (true) {
    try {
      return await change();
    } catch (error) {
      if (!isConnectionError(error) || state.isClosed()) {
        throw error;
      }

      await sleep(retryMs);
    }
  }
}

// Whether the worker is closing without having reached the server.
export function isCutOff({ state }: Pick<MillDeps, "state">, error: unknown): boolean {
  return state.isClosed() && isConnectionError(error);
}
