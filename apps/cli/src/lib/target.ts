import { statSync } from "node:fs";
import { resolve } from "node:path";
import {
  parseTarget,
  validateJobId,
  type IdSource,
  type JobTarget,
  type ParsedValue,
} from "@openmill/core";
import { InvalidArgumentError } from "commander";

export interface TargetInputOptions {
  id?: string;
  prompt?: string;
  deps?: string[];
  interactive?: boolean;
}

export interface ResolvedTargetInput {
  id: string | undefined;
  idSource: IdSource;
  target: JobTarget;
  dependsOn: string[];
  interactive: boolean;
}

export function collectOption(value: string, previous: string[]): string[] {
  return [...previous, value];
}

export function parseOption<T>(parse: (value: string) => ParsedValue<T>) {
  return (value: string): T => {
    const parsed = parse(value);

    if (!parsed.ok) {
      throw new InvalidArgumentError(parsed.error);
    }

    return parsed.value;
  };
}

// On the command line, "default" clears an inherited setting.
export function clearableValue<T extends string>(value: T): Exclude<T, "default"> | null {
  return value.trim() === "default" ? null : (value as Exclude<T, "default">);
}

export function parseDeps(raw: string[] | undefined): string[] {
  if (!raw) {
    return [];
  }

  const deps = new Set<string>();

  for (const entry of raw) {
    for (const part of entry.split(",")) {
      const trimmed = part.trim();

      if (trimmed === "") {
        throw new Error("--deps must not contain empty job IDs");
      }

      const valid = validateJobId(trimmed);

      if (!valid.ok) {
        throw new Error(`invalid dependency: ${valid.error}`);
      }

      deps.add(valid.value);
    }
  }

  return [...deps];
}

export function resolveFileTarget(filePath: string, cwd: string): { kind: "file"; path: string } {
  const absPath = resolve(cwd, filePath);
  let stats;

  try {
    stats = statSync(absPath);
  } catch {
    throw new Error(`file not found: ${absPath}`);
  }

  if (!stats.isFile()) {
    throw new Error(`not a file: ${absPath}`);
  }

  return { kind: "file", path: absPath };
}

export function resolveTargetInput(
  target: string | undefined,
  options: TargetInputOptions,
  cwd: string,
): ResolvedTargetInput {
  const interactive = Boolean(options.interactive);
  const parsed = parseTarget({
    target,
    prompt: options.prompt,
    id: options.id,
    interactive,
  });

  if (!parsed.ok) {
    throw new Error(parsed.error);
  }

  const resolvedTarget =
    parsed.value.target.kind === "file"
      ? resolveFileTarget(parsed.value.target.path, cwd)
      : parsed.value.target;

  return {
    id: parsed.value.id,
    idSource: parsed.value.idSource,
    target: resolvedTarget,
    dependsOn: parseDeps(options.deps),
    interactive,
  };
}
