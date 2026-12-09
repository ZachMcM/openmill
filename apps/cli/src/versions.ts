import { isAbsolute, relative, resolve, sep } from "node:path";

export const MIN_NODE_MAJOR = 24;

export function meetsNodeVersion(version: string): boolean {
  return Number(version.replace(/^v/, "").split(".")[0]) >= MIN_NODE_MAJOR;
}

export function isInside(path: string, dir: string): boolean {
  const rel = relative(resolve(dir), resolve(path));

  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

export function installedGlobalVersion(npmLsOutput: string, name: string): string | undefined {
  const parsed = JSON.parse(npmLsOutput || "{}") as {
    dependencies?: Record<string, { version?: string }>;
  };

  return parsed.dependencies?.[name]?.version;
}

export interface ParsedVersion {
  major: number;
  minor: number;
  patch: number;
  rc: number | null;
}

export interface ReleaseLike {
  tag_name: string;
  draft?: boolean;
  prerelease?: boolean;
}

const VERSION_PATTERN = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-rc\.(0|[1-9]\d*))?$/;

export function parseVersion(raw: string): ParsedVersion | null {
  const match = VERSION_PATTERN.exec(raw.trim());

  if (!match) {
    return null;
  }

  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    rc: match[4] === undefined ? null : Number(match[4]),
  };
}

function compareParsed(a: ParsedVersion, b: ParsedVersion): number {
  if (a.major !== b.major) {
    return Math.sign(a.major - b.major);
  }

  if (a.minor !== b.minor) {
    return Math.sign(a.minor - b.minor);
  }

  if (a.patch !== b.patch) {
    return Math.sign(a.patch - b.patch);
  }

  if (a.rc === b.rc) {
    return 0;
  }

  if (a.rc === null) {
    return 1;
  }

  if (b.rc === null) {
    return -1;
  }

  return Math.sign(a.rc - b.rc);
}

export function compareVersions(a: string, b: string): number {
  const parsedA = parseVersion(a);

  if (!parsedA) {
    throw new Error(`invalid version: ${a}`);
  }

  const parsedB = parseVersion(b);

  if (!parsedB) {
    throw new Error(`invalid version: ${b}`);
  }

  return compareParsed(parsedA, parsedB);
}

export function isNewerVersion(candidate: string, current: string): boolean {
  const parsedCandidate = parseVersion(candidate);
  const parsedCurrent = parseVersion(current);

  if (!parsedCandidate || !parsedCurrent) {
    return false;
  }

  return compareParsed(parsedCandidate, parsedCurrent) > 0;
}

export function isPrerelease(version: string): boolean {
  const parsed = parseVersion(version);

  return parsed !== null && parsed.rc !== null;
}

export function pickLatestRelease<T extends ReleaseLike>(
  releases: readonly T[],
  options: { prerelease: boolean },
): T | undefined {
  let best: { release: T; parsed: ParsedVersion } | undefined;

  for (const release of releases) {
    if (release.draft) {
      continue;
    }

    const parsed = parseVersion(release.tag_name);

    if (!parsed) {
      continue;
    }

    if (!options.prerelease && (release.prerelease || parsed.rc !== null)) {
      continue;
    }

    if (!best || compareParsed(parsed, best.parsed) > 0) {
      best = { release, parsed };
    }
  }

  return best?.release;
}
