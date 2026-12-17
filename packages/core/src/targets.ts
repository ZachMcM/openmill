import type { ParsedValue } from "./config.ts";
import type { PromptTarget } from "./prompts.ts";

export const TARGET_KINDS = [
  "file",
  "linear",
  "jira",
  "notion",
  "github",
  "prompt",
  "none",
  "pr",
  "branch",
] as const;

export type TargetKind = (typeof TARGET_KINDS)[number];

export const ID_SOURCES = ["explicit", "derived"] as const;

export type IdSource = (typeof ID_SOURCES)[number];

export type JobTarget =
  | { kind: "linear"; url: string }
  | { kind: "jira"; url: string }
  | { kind: "notion"; url: string }
  | { kind: "github"; url: string }
  | { kind: "file"; path: string }
  | { kind: "prompt"; text: string }
  | { kind: "none" };

export interface ParseTargetInput {
  target?: string;
  prompt?: string;
  id?: string;
  interactive?: boolean;
}

export interface ParsedTarget {
  id: string | undefined;
  idSource: IdSource;
  target: JobTarget;
}

export interface SlugifyOptions {
  maxWords?: number;
  maxLength?: number;
  dropStopWords?: boolean;
}

// Job IDs become git branch names in `openmill/<id>`, so reject invalid ref-name components.
const JOB_ID_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/;
const ISSUE_KEY_PATTERN = /^[A-Za-z][A-Za-z0-9_]*-\d+$/;
const GITHUB_ISSUE_PATH = /^\/([^/]+)\/([^/]+)\/issues\/([1-9]\d*)\/?$/;
const HTTP_URL_PREFIX = /^https?:\/\//i;
const NOTION_HEX_ID = /^[0-9a-f]{32}$/i;
const NOTION_TRAILING_HEX_ID = /-[0-9a-f]{32}$/i;

const STOP_WORDS = new Set([
  "a",
  "an",
  "and",
  "are",
  "as",
  "at",
  "be",
  "by",
  "can",
  "could",
  "do",
  "for",
  "from",
  "i",
  "in",
  "into",
  "is",
  "it",
  "me",
  "my",
  "of",
  "on",
  "or",
  "please",
  "should",
  "that",
  "the",
  "this",
  "to",
  "we",
  "with",
  "would",
  "you",
]);

const DEFAULT_SLUG_MAX_WORDS = 4;
const DEFAULT_SLUG_MAX_LENGTH = 40;
const FILE_SLUG_MAX_LENGTH = 48;

export function validateJobId(id: string): ParsedValue<string> {
  const trimmed = id.trim();

  if (trimmed === "") {
    return { ok: false, error: "job id must not be empty" };
  }

  if (
    !JOB_ID_PATTERN.test(trimmed) ||
    trimmed.includes("..") ||
    trimmed.endsWith(".") ||
    trimmed.endsWith(".lock")
  ) {
    return {
      ok: false,
      error: `invalid job id ${JSON.stringify(id)}: use letters, digits, ".", "_", or "-" without leading "."/"-", "..", or trailing "."/".lock"`,
    };
  }

  return { ok: true, value: trimmed };
}

export function slugify(text: string, options: SlugifyOptions = {}): string | undefined {
  const {
    maxWords = DEFAULT_SLUG_MAX_WORDS,
    maxLength = DEFAULT_SLUG_MAX_LENGTH,
    dropStopWords = true,
  } = options;
  const firstLine = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line !== "");

  if (!firstLine) {
    return undefined;
  }

  const cleaned = firstLine.replace(/^[#>*\-\s]+/, "");
  const allTokens = cleaned.toLowerCase().match(/[a-z0-9]+/g) ?? [];

  if (allTokens.length === 0) {
    return undefined;
  }

  const filtered = dropStopWords ? allTokens.filter((token) => !STOP_WORDS.has(token)) : allTokens;
  const tokens = (filtered.length > 0 ? filtered : allTokens).slice(0, maxWords);
  const parts: string[] = [];
  let length = 0;

  for (const token of tokens) {
    const nextLength = parts.length === 0 ? token.length : length + 1 + token.length;

    if (nextLength <= maxLength) {
      parts.push(token);
      length = nextLength;
    } else if (parts.length === 0) {
      parts.push(token.slice(0, maxLength));
      break;
    } else {
      break;
    }
  }

  const candidate = parts.join("-");
  const valid = validateJobId(candidate);

  return valid.ok ? valid.value : undefined;
}

export function nextAvailableId(base: string, taken: ReadonlySet<string>): string {
  if (!taken.has(base)) {
    return base;
  }

  let suffix = 2;

  while (taken.has(`${base}-${suffix}`)) {
    suffix += 1;
  }

  return `${base}-${suffix}`;
}

export function fallbackIdPrefix(kind: TargetKind): string {
  switch (kind) {
    case "none":
      return "session";
    case "prompt":
      return "prompt";
    case "notion":
      return "notion";
    case "file":
      return "file";
    case "linear":
    case "jira":
    case "github":
      return "job";
    case "pr":
      return "pr";
    case "branch":
      return "branch";
  }
}

export function targetToPromptTarget(target: JobTarget): PromptTarget | undefined {
  return target.kind === "none" ? undefined : target;
}

function buildParsedTarget(
  target: JobTarget,
  explicitId: string | undefined,
  derivedId: string | undefined,
): ParsedValue<ParsedTarget> {
  if (explicitId !== undefined) {
    const valid = validateJobId(explicitId);

    return valid.ok
      ? { ok: true, value: { id: valid.value, idSource: "explicit", target } }
      : valid;
  }

  return { ok: true, value: { id: derivedId, idSource: "derived", target } };
}

function deriveNotionId(segments: string[]): string | undefined {
  const last = segments.at(-1);

  if (!last) {
    return undefined;
  }

  let decoded = last;

  try {
    decoded = decodeURIComponent(last);
  } catch {
    // Keep raw segment if percent-encoding is malformed.
  }

  if (NOTION_HEX_ID.test(decoded)) {
    return undefined;
  }

  const title = decoded.replace(NOTION_TRAILING_HEX_ID, "");

  return slugify(title);
}

function parseUrlTarget(raw: string, explicitId: string | undefined): ParsedValue<ParsedTarget> {
  const url = URL.parse(raw);

  if (!url) {
    return { ok: false, error: `invalid URL: ${raw}` };
  }

  const host = url.hostname.toLowerCase();
  const segments = url.pathname.split("/").filter(Boolean);

  if (host === "linear.app" || host === "www.linear.app") {
    const issueIndex = segments.indexOf("issue");
    const key = issueIndex >= 0 ? segments[issueIndex + 1] : undefined;

    if (!key || !ISSUE_KEY_PATTERN.test(key)) {
      return {
        ok: false,
        error: "unsupported Linear URL: expected https://linear.app/<workspace>/issue/<KEY>",
      };
    }

    return buildParsedTarget({ kind: "linear", url: raw }, explicitId, key.toLowerCase());
  }

  if (
    host === "github.com" ||
    host === "www.github.com" ||
    (host.endsWith(".ghe.com") && !host.startsWith("."))
  ) {
    const match = GITHUB_ISSUE_PATH.exec(url.pathname);
    const number = match?.[3];

    if (!number) {
      return {
        ok: false,
        error: "unsupported GitHub URL: expected https://github.com/<owner>/<repo>/issues/<number>",
      };
    }

    return buildParsedTarget({ kind: "github", url: raw }, explicitId, `gh-${number}`);
  }

  if (
    host === "notion.so" ||
    host === "www.notion.so" ||
    (host.endsWith(".notion.site") && !host.startsWith("."))
  ) {
    return buildParsedTarget({ kind: "notion", url: raw }, explicitId, deriveNotionId(segments));
  }

  const selectedIssue = url.searchParams.get("selectedIssue");
  const browseIndex = segments.indexOf("browse");
  const browseKey =
    browseIndex >= 0 && browseIndex === segments.length - 2 ? segments[browseIndex + 1] : undefined;
  const jiraKey = [selectedIssue, browseKey].find(
    (candidate): candidate is string =>
      typeof candidate === "string" && ISSUE_KEY_PATTERN.test(candidate),
  );

  if (jiraKey) {
    return buildParsedTarget({ kind: "jira", url: raw }, explicitId, jiraKey.toLowerCase());
  }

  return {
    ok: false,
    error: "unsupported URL: only GitHub, Linear, Jira, and Notion URLs are supported",
  };
}

export function deriveFileId(filePath: string): string | undefined {
  const base = filePath.split(/[/\\]/).at(-1) ?? "";
  const dot = base.lastIndexOf(".");
  const stem = dot > 0 ? base.slice(0, dot) : base;

  return slugify(stem, {
    dropStopWords: false,
    maxWords: Number.POSITIVE_INFINITY,
    maxLength: FILE_SLUG_MAX_LENGTH,
  });
}

export function parseTarget({
  target,
  prompt,
  id,
  interactive = false,
}: ParseTargetInput): ParsedValue<ParsedTarget> {
  if (target !== undefined && prompt !== undefined) {
    return { ok: false, error: "cannot pass both a target and --prompt" };
  }

  if (prompt !== undefined) {
    const text = prompt.trim();

    if (text === "") {
      return { ok: false, error: "prompt must not be empty" };
    }

    return buildParsedTarget({ kind: "prompt", text }, id, slugify(text));
  }

  if (target === undefined) {
    if (!interactive) {
      return {
        ok: false,
        error:
          "provide a target (GitHub, Linear, Jira, or Notion URL, or file path), --prompt, or --interactive",
      };
    }

    return buildParsedTarget({ kind: "none" }, id, undefined);
  }

  const trimmed = target.trim();

  if (trimmed === "") {
    return { ok: false, error: "target must not be empty" };
  }

  if (HTTP_URL_PREFIX.test(trimmed)) {
    return parseUrlTarget(trimmed, id);
  }

  return buildParsedTarget({ kind: "file", path: trimmed }, id, deriveFileId(trimmed));
}
