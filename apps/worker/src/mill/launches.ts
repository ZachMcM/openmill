export interface LaunchTracker {
  // While a launch is in flight, the runner may still be creating or replacing the job's session.
  isLaunching(jobKey: number): boolean;
  // Runs a job's launches one at a time, so overlapping launches can't both create or reopen its session.
  track<T>(jobKey: number, task: () => Promise<T>): Promise<T>;
  waitFor(jobKey: number): Promise<void>;
  drain(): Promise<void>;
}

interface Launch extends Promise<unknown> {
  jobKey: number;
}

export function createLaunchTracker(): LaunchTracker {
  const launches = new Set<Launch>();

  const launchesOf = (jobKey: number) => [...launches].filter((launch) => launch.jobKey === jobKey);

  return {
    isLaunching: (jobKey) => launchesOf(jobKey).length > 0,
    track(jobKey, task) {
      const result = Promise.allSettled(launchesOf(jobKey))
        .then(task)
        .finally(() => {
          launches.delete(launch);
        });
      const launch: Launch = Object.assign(result, { jobKey });

      launches.add(launch);

      return result;
    },
    async waitFor(jobKey) {
      await Promise.allSettled(launchesOf(jobKey));
    },
    async drain() {
      await Promise.allSettled(launches);
    },
  };
}
