import { realpathSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { resolvePaths } from "@openmill/server";
import { run, runInherited } from "./system.ts";
import { isInside } from "./versions.ts";

const DEFAULT_REPO = "ZachMcM/openmill";

export interface UpdateOptions {
  prerelease: boolean;
  version?: string;
  force: boolean;
}

function realpathOrResolve(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

async function detectAuthToken(): Promise<string | undefined> {
  const fromEnv = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;

  if (fromEnv) {
    return fromEnv;
  }

  const result = await run("gh", ["auth", "token"]);

  if (result.ok) {
    const token = result.stdout.trim();

    if (token) {
      return token;
    }
  }

  return undefined;
}

async function downloadInstaller(repo: string, token: string | undefined): Promise<string> {
  const headers: Record<string, string> = { "User-Agent": "openmill-cli" };

  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  const urls = [
    `https://github.com/${repo}/releases/latest/download/install.sh`,
    `https://raw.githubusercontent.com/${repo}/main/install.sh`,
  ];

  let lastStatus: number | undefined;

  for (const url of urls) {
    const response = await fetch(url, { headers });

    if (response.ok) {
      return response.text();
    }

    lastStatus = response.status;
  }

  throw new Error(`Failed to download install.sh (HTTP ${lastStatus ?? "unknown"})`);
}

export async function update(options: UpdateOptions): Promise<void> {
  const paths = resolvePaths();
  const versionsDir = realpathOrResolve(join(paths.home, "versions"));
  const bin = realpathSync(process.argv[1] as string);

  if (!isInside(bin, versionsDir)) {
    console.log(
      "Running from a source checkout; pull and rebuild instead of running openmill update.",
    );

    return;
  }

  const repo = process.env.OPENMILL_REPO ?? DEFAULT_REPO;
  const token = await detectAuthToken();
  const script = await downloadInstaller(repo, token);
  const tempDir = await mkdtemp(join(tmpdir(), "openmill-update-"));

  try {
    const scriptPath = join(tempDir, "install.sh");

    await writeFile(scriptPath, script, { mode: 0o700 });

    const args = [scriptPath];

    if (options.prerelease) {
      args.push("--prerelease");
    }

    if (options.version) {
      args.push("--version", options.version);
    }

    if (options.force) {
      args.push("--force");
    }

    process.exitCode = await runInherited("sh", args);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}
