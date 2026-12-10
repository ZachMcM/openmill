export const DEFAULT_PAUSE = 60_000;

type ResponseLimit =
  | { kind: "sso"; url: string | undefined }
  | { kind: "primary"; until: number }
  | { kind: "secondary"; until: number }
  | { kind: "forbidden" };

type ErrorLimit =
  | { kind: "sso"; url: string | undefined }
  | { kind: "primary" }
  | { kind: "secondary" };

const SECONDARY = /secondary rate limit|abuse/i;

export function classifyResponse(
  status: number,
  headers: Headers,
  body: string,
  now: number,
): ResponseLimit {
  const sso = headers.get("x-github-sso");

  if (sso !== null) {
    return { kind: "sso", url: /url=(\S+)/.exec(sso)?.[1] };
  }

  if (headers.get("x-ratelimit-remaining") === "0") {
    const reset = Number(headers.get("x-ratelimit-reset")) * 1000;

    return { kind: "primary", until: reset > now ? reset : now + DEFAULT_PAUSE };
  }

  const retryAfter = Number(headers.get("retry-after"));

  if (retryAfter > 0 || status === 429 || SECONDARY.test(body)) {
    return { kind: "secondary", until: now + (retryAfter > 0 ? retryAfter * 1000 : DEFAULT_PAUSE) };
  }

  return { kind: "forbidden" };
}

export function classifyError(message: string): ErrorLimit | undefined {
  if (/SAML|\bSSO\b/i.test(message)) {
    return { kind: "sso", url: /https?:\/\/\S+\/sso\S*/.exec(message)?.[0] };
  }

  if (SECONDARY.test(message) || /HTTP 429/.test(message)) {
    return { kind: "secondary" };
  }

  if (/rate limit/i.test(message)) {
    return { kind: "primary" };
  }

  return undefined;
}

export function ssoMessage(host: string, url: string | undefined): string {
  const where = url ? `at ${url}` : `in GitHub's token settings for the organization`;

  return `GitHub on ${host} requires SAML SSO authorization for the gh token; authorize it ${where}`;
}

export class GitHubPause {
  private pausedUntil = 0;
  private readonly log: (message: string) => void;

  constructor(log: (message: string) => void) {
    this.log = log;
  }

  get until(): number {
    return this.pausedUntil;
  }

  active(now = Date.now()): boolean {
    return now < this.pausedUntil;
  }

  extend(until: number, why: string): void {
    const running = !this.active();

    this.pausedUntil = Math.max(this.pausedUntil, until);

    if (running && this.active()) {
      this.log(
        `PR watcher paused GitHub requests until ${new Date(this.pausedUntil).toISOString()}: ${why}`,
      );
    }
  }
}
