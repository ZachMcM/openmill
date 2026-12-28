import { isAbsolute, relative, resolve, sep } from "node:path";
import { compareVersions, parseVersion } from "@openmill/core";

export const MIN_NODE_MAJOR = 24;

export function meetsNodeVersion(version: string): boolean {
  return Number(version.replace(/^v/, "").split(".")[0]) >= MIN_NODE_MAJOR;
}

export function isInside(path: string, dir: string): boolean {
  const rel = relative(resolve(dir), resolve(path));

  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

export interface ReleaseLike {
  tag_name: string;
  draft?: boolean;
  prerelease?: boolean;
}

export function isPrerelease(version: string): boolean {
  const parsed = parseVersion(version);

  return parsed !== null && parsed.rc !== null;
}

export function pickLatestRelease<T extends ReleaseLike>(
  releases: readonly T[],
  options: { prerelease: boolean },
): T | undefined {
  let best: T | undefined;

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

    if (!best || compareVersions(release.tag_name, best.tag_name) > 0) {
      best = release;
    }
  }

  return best;
}
