import type { Config, PrObservation } from "@openmill/core";
import type { Db, Job } from "@openmill/db";
import type { GitHub } from "../github.ts";
import type { Notify } from "../notifier/index.ts";
import type { Paths } from "../paths.ts";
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
  staleHeads: Map<number, string>;
  schedule: () => void;
  emitChange: () => void;
  refresh: (job: Job) => Promise<PrObservation | undefined>;
  wakeThreads: () => void;
}
