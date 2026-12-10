import type { ParsedValue } from "./config.ts";
import type { PromptTarget } from "./prompts.ts";

export const TARGET_KINDS = ["file", "linear", "jira", "notion", "prompt", "none"] as const;

export type TargetKind = (typeof TARGET_KINDS)[number];

export type JobTarget =
  | { kind: "linear"; url: string }
  | { kind: "jira"; url: string }
  | { kind: "notion"; url: string }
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
  id: string;
  target: JobTarget;
}

// Job IDs become git branch names in `openmill/<id>`, so reject invalid ref-name components.
const JOB_ID_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/;
const ISSUE_KEY_PATTERN = /^[A-Za-z][A-Za-z0-9_]*-\d+$/;
const HTTP_URL_PREFIX = /^https?:\/\//i;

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

export function targetToPromptTarget(target: JobTarget): PromptTarget | undefined {
  return target.kind === "none" ? undefined : target;
}

function resolveId(
  explicitId: string | undefined,
  derivedId: string | undefined,
  missingError: string,
): ParsedValue<string> {
  if (explicitId !== undefined) {
    return validateJobId(explicitId);
  }

  if (!derivedId) {
    return { ok: false, error: missingError };
  }

  return validateJobId(derivedId);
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

    const id = validateJobId(explicitId ?? key.toLowerCase());

    return id.ok ? { ok: true, value: { id: id.value, target: { kind: "linear", url: raw } } } : id;
  }

  if (
    host === "notion.so" ||
    host === "www.notion.so" ||
    (host.endsWith(".notion.site") && !host.startsWith("."))
  ) {
    const id = resolveId(explicitId, undefined, "Notion URLs require --id");

    return id.ok ? { ok: true, value: { id: id.value, target: { kind: "notion", url: raw } } } : id;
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
    const id = validateJobId(explicitId ?? jiraKey.toLowerCase());

    return id.ok ? { ok: true, value: { id: id.value, target: { kind: "jira", url: raw } } } : id;
  }

  return {
    ok: false,
    error: "unsupported URL: only Linear, Jira, and Notion URLs are supported",
  };
}

function deriveFileId(filePath: string): string {
  const base = filePath.split(/[/\\]/).at(-1) ?? "";
  const dot = base.lastIndexOf(".");
  const stem = dot > 0 ? base.slice(0, dot) : base;

  return stem
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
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

    const validId = resolveId(id, undefined, "--prompt requires --id");

    return validId.ok
      ? { ok: true, value: { id: validId.value, target: { kind: "prompt", text } } }
      : validId;
  }

  if (target === undefined) {
    if (!interactive) {
      return {
        ok: false,
        error:
          "provide a target (Linear, Jira, or Notion URL, or file path), --prompt, or --interactive",
      };
    }

    const validId = resolveId(id, undefined, "--interactive without a target requires --id");

    return validId.ok
      ? { ok: true, value: { id: validId.value, target: { kind: "none" } } }
      : validId;
  }

  const trimmed = target.trim();

  if (trimmed === "") {
    return { ok: false, error: "target must not be empty" };
  }

  if (HTTP_URL_PREFIX.test(trimmed)) {
    return parseUrlTarget(trimmed, id);
  }

  const validId = resolveId(
    id,
    deriveFileId(trimmed),
    `cannot derive a job id from ${JSON.stringify(trimmed)}; pass --id`,
  );

  return validId.ok
    ? { ok: true, value: { id: validId.value, target: { kind: "file", path: trimmed } } }
    : validId;
}
