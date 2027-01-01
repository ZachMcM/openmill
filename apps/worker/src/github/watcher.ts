import {
  FINISHED_STATES,
  WATCHED_STATES,
  diffObservation,
  isTrusted,
  observe,
  parsePrUrl,
  resolveRepoConfig,
  stackedOn,
  type PrAuthor,
  type PrEvent,
  type PrObservation,
  type PrRef,
  type PrSnapshot,
  type StateJob,
} from "@openmill/core";
import type { ConfigReader } from "../sys/config-store.ts";
import type { WorkerStateSync } from "../worker/state-sync.ts";
import type { GitHub } from "./client.ts";
import { FastLane, type LaneTarget } from "./fast-lane.ts";
import { DEFAULT_PAUSE, classifyError, ssoMessage } from "./limits.ts";
import { appendPage, pageQuery, parseWatchResponse, watchQuery } from "./pr-query.ts";

const LOW_BUDGET = 0.1;
const SAFETY_NET_INTERVAL = 120_000;
const CHECK_WINDOW = 2_000;

interface Target {
  job: StateJob;
  ref: PrRef;
  localRepoPath: string;
  owned: boolean;
}

export interface WatcherOptions {
  state: WorkerStateSync;
  github: GitHub;
  config: ConfigReader;
  onChange: (
    job: StateJob,
    events: PrEvent[],
    observation: PrObservation,
    hadOpenRun: boolean,
  ) => void | Promise<void>;
  onTitle: (job: StateJob, title: string) => void | Promise<void>;
  onMergeable: (job: StateJob, mergeable: boolean | null) => void | Promise<void>;
  log: (message: string) => void;
  debug: (message: string) => void;
}

function describeAuthor(author: PrAuthor | null): string {
  return author ? `${author.login} (${author.association})` : "unknown";
}

export class PrWatcher {
  private timer: NodeJS.Timeout | undefined;
  private polling: Promise<void> | undefined;
  private waitUntil = 0;
  private closed = false;
  private readonly fetchedAt = new Map<number, number>();
  private readonly trailing = new Map<number, NodeJS.Timeout>();
  private readonly fetching = new Set<Promise<void>>();
  private readonly lane: FastLane;
  private readonly options: WatcherOptions;

  constructor(options: WatcherOptions) {
    this.options = options;
    this.lane = new FastLane({
      github: options.github,
      targets: () => this.laneTargets(),
      onCheck: (job, mergeable) => this.check(job, mergeable),
      log: options.log,
      debug: options.debug,
    });
  }

  poll(): void {
    if (this.closed || this.polling) {
      return;
    }

    clearTimeout(this.timer);
    this.timer = undefined;
    this.polling = this.tick()
      .catch((error: unknown) => this.options.log(`PR watcher tick failed: ${String(error)}`))
      .finally(() => {
        this.polling = undefined;
        this.wake();
      });
  }

  wake(): void {
    this.lane.start();

    if (this.closed || this.timer || this.polling || this.targets().length === 0) {
      return;
    }

    const delay = Math.max(SAFETY_NET_INTERVAL, this.waitUntil - Date.now());

    this.timer = setTimeout(() => this.poll(), delay);
  }

  check(job: StateJob, mergeable?: boolean | null): void {
    const owned = job.workerId === this.options.state.workerId;

    if (owned && mergeable !== undefined) {
      this.recordMergeable(job, mergeable);
    }

    if (this.closed || this.trailing.has(job.key)) {
      return;
    }

    const wait = (this.fetchedAt.get(job.key) ?? -Infinity) + CHECK_WINDOW - Date.now();

    if (wait <= 0) {
      this.fetch(job);

      return;
    }

    this.trailing.set(
      job.key,
      setTimeout(() => {
        this.trailing.delete(job.key);
        this.fetch(job);
      }, wait),
    );
  }

  async refresh(job: StateJob): Promise<PrObservation | undefined> {
    const target = this.targetFor(job);

    return target ? (await this.pollRepo([target])).get(job.key) : undefined;
  }

  async close(): Promise<void> {
    this.closed = true;
    clearTimeout(this.timer);

    for (const timer of this.trailing.values()) {
      clearTimeout(timer);
    }

    await Promise.all([this.polling, this.lane.close(), ...this.fetching]);
  }

  private track<T>(task: Promise<T>): void {
    const tracked = task.then(
      () => {},
      () => {},
    );

    this.fetching.add(tracked);
    void tracked.finally(() => this.fetching.delete(tracked));
  }

  private fetch(job: StateJob): void {
    const target = this.targetFor(job);

    if (!target || Date.now() < this.waitUntil) {
      return;
    }

    this.fetchedAt.set(job.key, Date.now());
    this.track(
      this.pollRepo([target]).catch((error: unknown) =>
        this.repoFailed(
          `${target.ref.host}/${target.ref.owner}/${target.ref.name}`,
          [target],
          error,
        ),
      ),
    );
  }

  private recordMergeable(job: StateJob, mergeable: boolean | null): void {
    const { state, onMergeable, log } = this.options;
    const stored = state.getObservation(job.key);

    this.track(
      (async () => {
        if (stored?.prUrl === job.prUrl && stored.mergeable !== mergeable) {
          await state.updateObservation(job.key, { mergeable });
        }

        await onMergeable(job, mergeable);
      })().catch((error: unknown) =>
        log(`recording mergeable state for ${job.id} failed: ${String(error)}`),
      ),
    );
  }

  private localRepoPaths(): Map<string, string> {
    const paths = new Map<string, string>();
    const owned = this.options.state.ownedJobs();

    // Prefer an active checkout if a repo has historical rows pointing elsewhere.
    for (const job of owned) {
      if (!FINISHED_STATES.includes(job.state)) {
        paths.set(job.repoId, job.repoPath);
      }
    }

    for (const job of owned) {
      if (!paths.has(job.repoId)) {
        paths.set(job.repoId, job.repoPath);
      }
    }

    return paths;
  }

  private targetFor(job: StateJob, localPaths = this.localRepoPaths()): Target | undefined {
    const ref = WATCHED_STATES.includes(job.state) && job.prUrl ? parsePrUrl(job.prUrl) : undefined;

    if (!ref) {
      return undefined;
    }

    const owned = job.workerId === this.options.state.workerId;
    const localRepoPath = owned ? job.repoPath : localPaths.get(job.repoId);

    return localRepoPath ? { job, ref, localRepoPath, owned } : undefined;
  }

  private targets(): Target[] {
    const localPaths = this.localRepoPaths();

    return this.options.state.jobs().flatMap((job) => {
      const target = this.targetFor(job, localPaths);

      return target ? [target] : [];
    });
  }

  private laneTargets(): LaneTarget[] {
    const { state } = this.options;
    const jobs = state.jobs();

    return this.targets().map(({ job, ref, owned }) => {
      const stored = state.getObservation(job.key);
      const observation = stored?.prUrl === job.prUrl ? stored : undefined;

      return {
        job,
        ref,
        headSha: observation?.headSha,
        statuses: observation?.checks.checks.some((check) => check.kind === "status") ?? false,
        dependents: jobs.some((other) => stackedOn(other, job)),
        sibling: !owned,
      };
    });
  }

  private async tick(): Promise<void> {
    const repos = Map.groupBy(this.targets(), ({ ref }) => `${ref.host}/${ref.owner}/${ref.name}`);

    await Promise.all(
      [...repos].map(([repo, targets]) =>
        this.pollRepo(targets).catch((error: unknown) => this.repoFailed(repo, targets, error)),
      ),
    );
  }

  private async pollRepo(targets: Target[]): Promise<Map<number, PrObservation>> {
    const { github } = this.options;
    const [first] = targets as [Target, ...Target[]];
    const { host, owner, name } = first.ref;
    const cwd = first.localRepoPath;
    const response = parseWatchResponse(
      await github.graphql(cwd, host, watchQuery(targets.map(({ ref }) => ref.number)), {
        owner,
        name,
      }),
    );
    const { limit, remaining, resetAt } = response.rateLimit;

    if (remaining < limit * LOW_BUDGET) {
      this.waitFor(resetAt, `${remaining} of ${limit} GitHub GraphQL points left`);
    }

    const observations = new Map<number, PrObservation>();

    for (const target of targets) {
      const { job, ref } = target;
      const pr = response.prs.get(ref.number);

      if (!pr) {
        this.options.log(`PR watcher could not find ${job.prUrl} for ${job.id}`);
        continue;
      }

      const pages = [...pr.more];

      for (let page = pages.shift(); page; page = pages.shift()) {
        const json = await github.graphql(cwd, host, pageQuery(page.connection), {
          owner,
          name,
          number: ref.number,
          after: page.after,
        });

        pages.push(...appendPage(pr.snapshot, json));
      }

      const observation = await this.record(target, pr.title, pr.snapshot);

      if (observation) {
        observations.set(job.key, observation);
      }
    }

    return observations;
  }

  private async repoFailed(repo: string, targets: Target[], error: unknown): Promise<void> {
    const { localRepoPath, ref } = targets[0] as Target;
    const limit = classifyError(String(error));

    if (limit?.kind === "sso") {
      this.options.log(`PR watcher failed for ${repo}: ${ssoMessage(ref.host, limit.url)}`);

      return;
    }

    this.options.log(`PR watcher failed for ${repo}: ${String(error)}`);

    if (!limit) {
      return;
    }

    if (limit.kind === "secondary") {
      this.waitFor(new Date(Date.now() + DEFAULT_PAUSE), "GitHub secondary rate limit");

      return;
    }

    const resetAt = await this.options.github
      .graphqlResetAt(localRepoPath, ref.host)
      .catch(() => new Date(Date.now() + 60 * 60 * 1000));

    this.waitFor(resetAt, "GitHub rate limited the watcher");
  }

  private waitFor(resetAt: Date, why: string): void {
    this.waitUntil = Math.max(this.waitUntil, resetAt.getTime());
    this.options.log(`PR watcher waiting until ${resetAt.toISOString()}: ${why}`);
  }

  private async record(
    { job, localRepoPath, owned }: Target,
    title: string,
    snapshot: PrSnapshot,
  ): Promise<PrObservation | undefined> {
    const { state, config, debug, onChange, onTitle } = this.options;
    const current = state.getJob(job.key);

    if (!current || current.prUrl !== job.prUrl || job.prUrl === null) {
      return undefined;
    }

    if (!owned) {
      return this.recordSibling(current, snapshot);
    }

    const trustedBots = resolveRepoConfig(config.get(), localRepoPath).trusted_bots;

    for (const item of [...snapshot.threads, ...snapshot.reviews]) {
      if (!isTrusted(item.author, trustedBots)) {
        debug(
          `PR watcher ignoring ${item.id} on ${job.id} from untrusted author ${describeAuthor(item.author)}`,
        );
      }
    }

    for (const { id, author, latestAuthor } of snapshot.threads) {
      if (isTrusted(author, trustedBots) && !isTrusted(latestAuthor, trustedBots)) {
        debug(
          `PR watcher ignoring ${id} on ${job.id} until a trusted reply follows the untrusted reply from ${describeAuthor(latestAuthor)}`,
        );
      }
    }

    const observation = observe(snapshot, trustedBots);
    const stored = state.getObservation(job.key);
    const same = stored?.prUrl === job.prUrl ? stored : undefined;
    const previous: PrObservation | undefined = same && { ...same };
    const events = diffObservation(previous, observation);
    const runBefore = state.latestRun(job.key);
    const hadOpenRun = runBefore !== undefined && runBefore.endedAt === null;

    await state.saveObservation(job.key, {
      prUrl: job.prUrl,
      polledAt: Date.now(),
      state: observation.state,
      headSha: observation.headSha,
      checks: observation.checks,
      unresolvedThreads: observation.unresolvedThreads,
      heldThreads: observation.heldThreads,
      latestReviewId: observation.latestReviewId,
      threadComments: observation.threadComments,
      changesRequestedReviewId: observation.changesRequestedReviewId,
      readyNotifiedSha: same?.readyNotifiedSha ?? null,
      mergeable: same?.mergeable ?? null,
      prTitle: title,
    });

    await onTitle(current, title);

    if (events.length > 0) {
      await onChange(current, events, observation, hadOpenRun);
    }

    return observation;
  }

  private async recordSibling(
    current: StateJob,
    snapshot: PrSnapshot,
  ): Promise<PrObservation | undefined> {
    if (!current.prUrl) {
      return undefined;
    }

    const observation = observe(snapshot, []);
    const shouldReport =
      (observation.state === "MERGED" && current.state !== "merged") ||
      (observation.state === "CLOSED" && current.state !== "closed") ||
      (observation.state === "OPEN" && current.state === "closed");

    if (shouldReport) {
      await this.options.state.saveObservation(current.key, {
        prUrl: current.prUrl,
        polledAt: Date.now(),
        state: observation.state,
        headSha: observation.headSha,
        checks: observation.checks,
      });
    }

    return observation;
  }
}
