import type { Config, Paths, PrObservation } from "@openmill/core";
import type { Db, Job } from "@openmill/db";
import type { GitHub } from "../github/client.ts";
import type { Notify } from "../notifier/index.ts";
import type { Runner } from "../runner/types.ts";

export interface MillContext {
  db: Db;
  paths: Paths;
  runner: Runner;
  github: GitHub;
  log: (message: string) => void;
  debug: (message: string) => void;
  notifier: Notify;
  config: Config;
  preparing: Set<number>;
  launches: Set<Promise<void>>;
  followups: Set<Promise<void>>;
  staleHeads: Map<number, string>;
  schedule: () => void;
  emitChange: () => void;
  refresh: (job: Job) => Promise<PrObservation | undefined>;
  wakeThreads: () => void;
}
