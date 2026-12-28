import type { RunSummary } from "@openmill/core";
import pc from "picocolors";
import stringWidth from "string-width";
import { state } from "./ui.ts";

export function hyperlink(text: string, url: string): string {
  return `\x1b]8;;${url}\x07${text}\x1b]8;;\x07`;
}

export function formatFields(fields: ReadonlyArray<readonly [string, string]>): string {
  return fields.map(([label, value]) => `${pc.dim(`${label}:`.padEnd(12))}${value}`).join("\n");
}

const graphemes = new Intl.Segmenter();

export function truncate(text: string, room: number): string {
  if (stringWidth(text) <= room) {
    return text;
  }

  let kept = "";
  let width = 1;

  for (const { segment } of graphemes.segment(text)) {
    width += stringWidth(segment);

    if (width > room) {
      break;
    }

    kept += segment;
  }

  return `${kept.trimEnd()}…`;
}

export function columnWidths(header: string[], rows: string[][]): number[] {
  return header.map((title, column) =>
    Math.max(title.length, ...rows.map((row) => stringWidth(row[column] ?? ""))),
  );
}

// Columns left on the terminal line next to a table, negative when it's too wide. Output that isn't
// a terminal has no limit.
export function spareWidth(header: string[], rows: string[][], reserved: number): number {
  const columns = process.stdout.isTTY ? process.stdout.columns : undefined;
  const used = columnWidths(header, rows).reduce((sum, width) => sum + width + 2, -2);

  return columns ? columns - used - reserved : Infinity;
}

export function fitLastColumn(header: string[], rows: string[][], reserved: number): string[][] {
  const last = header.length - 1;
  const width = columnWidths(header, rows)[last] ?? 0;
  const room = Math.max(width + spareWidth(header, rows, reserved), header[last]?.length ?? 0);

  return rows.map((row) => [...row.slice(0, last), truncate(row[last] ?? "", room)]);
}

export function table(header: string[], rows: string[][]): string {
  const widths = columnWidths(header, rows);

  return [header.map((title) => pc.dim(title)), ...rows]
    .map((row) =>
      row
        .map((cell, column) => cell + " ".repeat((widths[column] ?? 0) - stringWidth(cell)))
        .join("  ")
        .trimEnd(),
    )
    .join("\n");
}

function duration(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  const minutes = Math.floor(seconds / 60);

  if (minutes < 1) {
    return `${seconds}s`;
  }

  return minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

function triggerLabel({ checks, reviewId, threads }: NonNullable<RunSummary["trigger"]>): string {
  return [
    checks.length > 0 && `failing checks ${checks.join(", ")}`,
    reviewId !== null && "review",
    threads.length > 0 && `${threads.length} ${threads.length === 1 ? "thread" : "threads"}`,
  ]
    .filter(Boolean)
    .join("; ");
}

export function formatRuns(runs: readonly RunSummary[], jobState: string): string {
  if (runs.length === 0) {
    return pc.dim("no runs yet");
  }

  const latest = runs.at(-1);
  const rows = runs.map((run) => {
    // An open run is only live if it's the latest. The job's state says if it's running or waiting.
    const open = run === latest ? state(jobState) : "-";

    return [
      String(run.id),
      run.kind,
      run.endedAt === null ? open : duration(run.endedAt - run.startedAt),
      run.gate ?? "-",
      run.result ? state(run.result.status) : "-",
    ];
  });
  const [header, ...lines] = table(["RUN", "KIND", "TIME", "GATE", "RESULT"], rows).split("\n");

  return [
    header,
    ...runs.flatMap(({ trigger, result }, index) => [
      lines[index],
      ...(trigger ? [`  ${pc.dim("trigger:")} ${triggerLabel(trigger)}`] : []),
      ...(result?.reason
        ? [`  ${pc.dim("reason:")} ${result.reason.replace(/\s+/g, " ").trim()}`]
        : []),
    ]),
  ].join("\n");
}
