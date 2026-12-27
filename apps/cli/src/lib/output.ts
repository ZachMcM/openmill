import pc from "picocolors";
import stringWidth from "string-width";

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
