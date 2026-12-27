import { stripVTControlCharacters as visible } from "node:util";
import pc from "picocolors";

export function hyperlink(text: string, url: string): string {
  return `\x1b]8;;${url}\x07${text}\x1b]8;;\x07`;
}

export function formatFields(fields: ReadonlyArray<readonly [string, string]>): string {
  return fields.map(([label, value]) => `${pc.dim(`${label}:`.padEnd(12))}${value}`).join("\n");
}

export function fitLastColumn(header: string[], rows: string[][], reserved = 0): string[][] {
  const columns = process.stdout.isTTY ? process.stdout.columns : undefined;
  const last = header.length - 1;
  const used = header
    .slice(0, last)
    .reduce(
      (sum, title, column) =>
        sum + Math.max(title.length, ...rows.map((row) => visible(row[column] ?? "").length)) + 2,
      0,
    );
  const room = columns ? Math.max(columns - used - reserved, header[last]?.length ?? 0) : Infinity;

  return rows.map((row) => {
    const text = (row[last] ?? "").replace(/\s+/g, " ").trim();
    const cell = text.length > room ? `${text.slice(0, room - 1)}…` : text;

    return [...row.slice(0, last), cell];
  });
}

export function table(header: string[], rows: string[][]): string {
  const widths = header.map((title, column) =>
    Math.max(title.length, ...rows.map((row) => visible(row[column] ?? "").length)),
  );

  return [header.map((title) => pc.dim(title)), ...rows]
    .map((row) =>
      row
        .map((cell, column) => cell + " ".repeat((widths[column] ?? 0) - visible(cell).length))
        .join("  ")
        .trimEnd(),
    )
    .join("\n");
}
