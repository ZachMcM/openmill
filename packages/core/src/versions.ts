import type { AgentName } from "./config.ts";

export const MIN_NODE_MAJOR = 24;

// The oldest releases that report their status to the terminal in a way Rex jobs can rely on. Earlier
// Pi versions don't report their trust prompt, and earlier Antigravity versions send the job's prompt
// before the user trusts the folder. OpenCode is the exception: it reported its status earlier, but
// not every API that openmill stops its turns and background commands with.
const MIN_AGENT_VERSIONS: Record<AgentName, string> = {
  claude: "2.1.295",
  codex: "0.163.0",
  pi: "1.6.1",
  grok: "1.0.52",
  opencode: "2.6.4",
  agy: "1.5.32",
};

export interface ParsedVersion {
  major: number;
  minor: number;
  patch: number;
  rc: number | null;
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

export function meetsNodeVersion(version: string): boolean {
  return Number(version.replace(/^v/, "").split(".")[0]) >= MIN_NODE_MAJOR;
}

export function supportedAgentVersion(agent: AgentName, output: string): string {
  const version = /\d+\.\d+\.\d+/.exec(output)?.[0];
  const minimum = MIN_AGENT_VERSIONS[agent];

  if (!version) {
    throw new Error(`${agent} --version didn't print a version; Rex jobs need ${minimum} or later`);
  }

  if (isNewerVersion(minimum, version)) {
    throw new Error(`${agent} is ${version}, but Rex jobs need ${minimum} or later`);
  }

  return version;
}
