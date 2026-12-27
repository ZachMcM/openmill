import { parsePrUrl } from "./adopt.ts";

// Anyone who can edit the PR controls its title, which ends up in terminals and in tab names. This
// drops what could move the cursor or reorder the text around it, and keeps the title on one line.
export function cleanPrTitle(title: string): string {
  return title
    .replace(/\p{Bidi_Control}/gu, "")
    .replace(/[\p{Cc}\u2028\u2029]+/gu, " ")
    .trim();
}

// What a job's tab or thread is called once its PR exists.
export function prLabel(job: { prUrl: string | null; prTitle: string | null }): string | null {
  const number = job.prUrl === null ? undefined : parsePrUrl(job.prUrl)?.number;

  return number && job.prTitle ? `#${number} ${job.prTitle}` : null;
}
