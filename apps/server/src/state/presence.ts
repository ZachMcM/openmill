import { FINISHED_STATES, type JobState, type WorkerPresence } from "@openmill/core";
import type { Job } from "@openmill/db";

interface ConnectedWorker {
  id: string;
  name: string;
  connectedAt: number;
  connections: number;
}

export class WorkerPresenceTracker {
  private readonly connected = new Map<string, ConnectedWorker>();

  connect(workerId: string, workerName: string): () => void {
    const existing = this.connected.get(workerId);

    if (existing) {
      existing.name = workerName;
      existing.connections += 1;
    } else {
      this.connected.set(workerId, {
        id: workerId,
        name: workerName,
        connectedAt: Date.now(),
        connections: 1,
      });
    }

    let released = false;

    return () => {
      if (released) {
        return;
      }

      released = true;

      const current = this.connected.get(workerId);

      if (!current) {
        return;
      }

      current.connections -= 1;

      if (current.connections <= 0) {
        this.connected.delete(workerId);
      }
    };
  }

  isOnline(workerId: string): boolean {
    return this.connected.has(workerId);
  }

  list(jobs: readonly Job[]): WorkerPresence[] {
    const workers = new Map<string, WorkerPresence>();

    for (const entry of this.connected.values()) {
      workers.set(entry.id, {
        id: entry.id,
        name: entry.name,
        online: true,
        connectedAt: entry.connectedAt,
      });
    }

    for (const job of jobs) {
      if (job.workerId === null || FINISHED_STATES.includes(job.state as JobState)) {
        continue;
      }

      if (!workers.has(job.workerId)) {
        workers.set(job.workerId, {
          id: job.workerId,
          name: job.workerName ?? job.workerId,
          online: false,
          connectedAt: null,
        });
      }
    }

    return [...workers.values()].toSorted(
      (left, right) =>
        Number(right.online) - Number(left.online) ||
        left.name.localeCompare(right.name) ||
        left.id.localeCompare(right.id),
    );
  }
}
