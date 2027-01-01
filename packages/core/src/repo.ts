export interface RemoteRef {
  host: string;
  owner: string;
  name: string;
  sshPort?: string;
}

export function parseGitRemote(raw: string): RemoteRef | undefined {
  const trimmed = raw.trim();

  if (trimmed === "") {
    return undefined;
  }

  const scpMatch = /^(?:[^@\s]+@)?([^:/\s]+):([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(trimmed);

  if (scpMatch) {
    const [, host, owner, name] = scpMatch as unknown as [string, string, string, string];

    return name.toLowerCase() === ".git" ? undefined : { host, owner, name };
  }

  const url = URL.parse(trimmed);

  if (!url || !url.hostname) {
    return undefined;
  }

  const segments = url.pathname.split("/").filter(Boolean);

  if (segments.length !== 2) {
    return undefined;
  }

  const [owner, rawName] = segments as [string, string];
  const name = rawName.replace(/\.git$/i, "");

  if (name === "") {
    return undefined;
  }

  const isHttp = url.protocol === "http:" || url.protocol === "https:";
  const host = isHttp ? url.host : url.hostname;
  const sshPort =
    !isHttp && url.port && !(url.protocol === "ssh:" && url.port === "22") ? url.port : undefined;

  return sshPort ? { host, owner, name, sshPort } : { host, owner, name };
}

export function canonicalRepoId(remoteUrl: string | undefined, repoPath: string): string {
  const remote = remoteUrl === undefined ? undefined : parseGitRemote(remoteUrl);

  if (!remote) {
    return repoPath;
  }

  const host = remote.sshPort ? `${remote.host}:${remote.sshPort}` : remote.host;

  return `${host}/${remote.owner}/${remote.name}`.toLowerCase();
}
