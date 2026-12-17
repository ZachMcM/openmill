import type { ParsedValue } from "./config.ts";
import { slugify, validateJobId } from "./targets.ts";

export interface PrRef {
  host: string;
  owner: string;
  name: string;
  number: number;
}

export interface RemoteRef {
  host: string;
  owner: string;
  name: string;
}

export type AdoptTarget =
  | { kind: "pr_url"; url: string; ref: PrRef }
  | { kind: "pr_number"; number: number }
  | { kind: "branch"; name: string };

const HTTP_URL_PREFIX = /^https?:\/\//i;
const PR_NUMBER_PATTERN = /^#?([1-9]\d*)$/;
const BRANCH_SLUG_MAX_LENGTH = 48;
const INVALID_BRANCH_CHARS = /[\s~^:?*[\\]/;

function hasControlChar(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);

    if (code < 0x20 || code === 0x7f) {
      return true;
    }
  }

  return false;
}

const PR_SUBPATHS = new Set(["files", "commits", "checks", "changes"]);

export function parsePrUrl(raw: string): PrRef | undefined {
  const url = URL.parse(raw);

  if (!url || (url.protocol !== "http:" && url.protocol !== "https:")) {
    return undefined;
  }

  const segments = url.pathname.split("/").filter(Boolean);

  if (segments.length < 4 || segments[2] !== "pull") {
    return undefined;
  }

  const [owner, name, , numberPart, subpage] = segments as [
    string,
    string,
    string,
    string,
    string | undefined,
  ];

  if (!/^[1-9]\d*$/.test(numberPart)) {
    return undefined;
  }

  const validTail =
    segments.length === 4 ||
    (segments.length === 5 && subpage !== undefined && PR_SUBPATHS.has(subpage)) ||
    (segments.length === 6 && subpage === "commits");

  if (!validTail) {
    return undefined;
  }

  return {
    host: url.host,
    owner,
    name,
    number: Number(numberPart),
  };
}

function canonicalPrUrl(ref: PrRef): string {
  return `https://${ref.host}/${ref.owner}/${ref.name}/pull/${ref.number}`;
}

export function parseGitRemote(raw: string): RemoteRef | undefined {
  const trimmed = raw.trim();

  if (trimmed === "") {
    return undefined;
  }

  const scpMatch = /^(?:[^@\s]+@)?([^:/\s]+):([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/.exec(trimmed);

  if (scpMatch) {
    const [, host, owner, name] = scpMatch as unknown as [string, string, string, string];

    return { host, owner, name };
  }

  const url = URL.parse(trimmed);

  if (!url || !url.hostname) {
    return undefined;
  }

  const segments = url.pathname.split("/").filter(Boolean);

  if (segments.length !== 2) {
    return undefined;
  }

  const [owner, rawName] = segments as [string, string];
  const name = rawName.replace(/\.git$/, "");
  const host = url.protocol === "http:" || url.protocol === "https:" ? url.host : url.hostname;

  return name === "" ? undefined : { host, owner, name };
}

export function sameRepository(remote: RemoteRef, pr: PrRef): boolean {
  if (
    remote.owner.toLowerCase() !== pr.owner.toLowerCase() ||
    remote.name.toLowerCase() !== pr.name.toLowerCase()
  ) {
    return false;
  }

  const remoteHost = remote.host.toLowerCase();
  const prHost = pr.host.toLowerCase();

  // SSH config aliases like `git@github-work:owner/repo.git` omit dots in the host name.
  if (!remoteHost.includes(".")) {
    return true;
  }

  if (remoteHost.includes(":") && prHost.includes(":")) {
    return remoteHost === prHost;
  }

  return remoteHost.split(":")[0] === prHost.split(":")[0];
}

export function validateBranchName(branch: string): ParsedValue<string> {
  const normalized = branch
    .trim()
    .replace(/^refs\/heads\//, "")
    .replace(/^refs\/remotes\/origin\//, "")
    .replace(/^origin\//, "");

  if (normalized === "") {
    return { ok: false, error: "branch name must not be empty" };
  }

  if (
    INVALID_BRANCH_CHARS.test(normalized) ||
    hasControlChar(normalized) ||
    normalized === "@" ||
    normalized.startsWith("-") ||
    normalized.startsWith("/") ||
    normalized.endsWith("/") ||
    normalized.endsWith(".") ||
    normalized.includes("//") ||
    normalized.includes("..") ||
    normalized.includes("@{") ||
    normalized
      .split("/")
      .some((part) => part === "" || part.startsWith(".") || part.endsWith(".lock"))
  ) {
    return { ok: false, error: `invalid branch name ${JSON.stringify(branch)}` };
  }

  return { ok: true, value: normalized };
}

export function parseAdoptTarget(raw: string): ParsedValue<AdoptTarget> {
  const trimmed = raw.trim();

  if (trimmed === "") {
    return { ok: false, error: "provide a GitHub PR URL, PR number, or branch name" };
  }

  if (HTTP_URL_PREFIX.test(trimmed)) {
    const ref = parsePrUrl(trimmed);

    if (!ref) {
      return {
        ok: false,
        error:
          "unsupported URL: expected a GitHub pull request URL like https://github.com/<owner>/<repo>/pull/<number>",
      };
    }

    return { ok: true, value: { kind: "pr_url", url: canonicalPrUrl(ref), ref } };
  }

  const numberMatch = PR_NUMBER_PATTERN.exec(trimmed);

  if (numberMatch?.[1]) {
    return { ok: true, value: { kind: "pr_number", number: Number(numberMatch[1]) } };
  }

  if (trimmed.startsWith("#")) {
    return { ok: false, error: `invalid pull request number ${JSON.stringify(raw)}` };
  }

  const branch = validateBranchName(trimmed);

  return branch.ok ? { ok: true, value: { kind: "branch", name: branch.value } } : branch;
}

export function deriveBranchId(branch: string, prNumber?: number): string | undefined {
  const stripped = branch.replace(/^openmill\//, "");
  const direct = validateJobId(stripped);

  if (direct.ok && !/[A-Z]/.test(direct.value) && direct.value.length <= BRANCH_SLUG_MAX_LENGTH) {
    return direct.value;
  }

  const slug = slugify(stripped, {
    dropStopWords: false,
    maxWords: Number.POSITIVE_INFINITY,
    maxLength: BRANCH_SLUG_MAX_LENGTH,
  });

  if (slug) {
    return slug;
  }

  return prNumber !== undefined ? `pr-${prNumber}` : undefined;
}
