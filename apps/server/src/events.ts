import type { JobSummary } from "./api.ts";

export interface JobList {
  jobs: JobSummary[];
  hidden: number;
}

export interface JobsEvent {
  event: "snapshot" | "update";
  data: JobList;
}

export interface EventBus {
  emit(): void;
  subscribe(listener: () => void): () => void;
}

export function createEventBus(log: (message: string) => void): EventBus {
  const listeners = new Set<() => void>();

  return {
    emit() {
      for (const listener of listeners) {
        try {
          listener();
        } catch (error) {
          log(`event listener failed: ${String(error)}`);
        }
      }
    },
    subscribe(listener) {
      listeners.add(listener);

      return () => listeners.delete(listener);
    },
  };
}

export interface SseMessage {
  event: string;
  data: string;
}

export function createSseParser(onMessage: (message: SseMessage) => void): (chunk: string) => void {
  let buffer = "";
  let event = "";
  let data: string[] = [];

  return (chunk) => {
    buffer += chunk;

    const lines = buffer.split("\n");

    buffer = lines.pop() ?? "";

    for (const line of lines.map((raw) => raw.replace(/\r$/, ""))) {
      if (line === "") {
        if (data.length > 0) {
          onMessage({ event: event || "message", data: data.join("\n") });
        }

        event = "";
        data = [];
      } else if (!line.startsWith(":")) {
        const colon = line.indexOf(":");
        const field = colon === -1 ? line : line.slice(0, colon);
        const value = colon === -1 ? "" : line.slice(colon + 1).replace(/^ /, "");

        if (field === "event") {
          event = value;
        } else if (field === "data") {
          data.push(value);
        }
      }
    }
  };
}
