#!/bin/sh
set -eu

OPENMILL_HOME="${OPENMILL_HOME:-$HOME/.openmill}"
OPENMILL_REPO="${OPENMILL_REPO:-ZachMcM/openmill}"

PRERELEASE=0
VERSION_ARG=""
FORCE=0
YES=0

while [ $# -gt 0 ]; do
  case "$1" in
    --prerelease)
      PRERELEASE=1
      shift
      ;;
    --version)
      if [ $# -lt 2 ]; then
        printf 'Error: --version requires a value\n' >&2
        exit 1
      fi
      VERSION_ARG="$2"
      shift 2
      ;;
    --version=*)
      VERSION_ARG="${1#--version=}"
      if [ -z "$VERSION_ARG" ]; then
        printf 'Error: --version requires a value\n' >&2
        exit 1
      fi
      shift
      ;;
    --force)
      FORCE=1
      shift
      ;;
    -y|--yes)
      YES=1
      shift
      ;;
    *)
      printf 'Error: unknown option: %s\n' "$1" >&2
      printf 'Usage: install.sh [--prerelease] [--version <tag>] [--force] [-y|--yes]\n' >&2
      exit 1
      ;;
  esac
done

if ! command -v node >/dev/null 2>&1; then
  printf 'Error: Node.js 24 or later is required, but `node` was not found on PATH.\n' >&2
  exit 1
fi

NODE_VERSION="$(node -p "process.versions.node")"
NODE_MAJOR="${NODE_VERSION%%.*}"
if [ "$NODE_MAJOR" -lt 24 ] 2>/dev/null; then
  printf 'Error: openmill requires Node.js 24 or later (found v%s).\n' "$NODE_VERSION" >&2
  exit 1
fi

TMPDIR_WORK="$(mktemp -d "${TMPDIR:-/tmp}/openmill-install.XXXXXX")"
STAGING_DIR=""
cleanup() {
  rm -rf "$TMPDIR_WORK"
  if [ -n "$STAGING_DIR" ] && [ -d "$STAGING_DIR" ]; then
    rm -rf "$STAGING_DIR"
  fi
}
trap cleanup EXIT INT TERM

OPENMILL_HOME="$OPENMILL_HOME" \
OPENMILL_REPO="$OPENMILL_REPO" \
OPENMILL_PRERELEASE="$PRERELEASE" \
OPENMILL_VERSION="$VERSION_ARG" \
OPENMILL_FORCE="$FORCE" \
OPENMILL_TMPDIR="$TMPDIR_WORK" \
node -e '
const crypto = require("node:crypto");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const home = process.env.OPENMILL_HOME;
const repo = process.env.OPENMILL_REPO;
const prerelease = process.env.OPENMILL_PRERELEASE === "1";
const versionArg = process.env.OPENMILL_VERSION || "";
const force = process.env.OPENMILL_FORCE === "1";
const tmpDir = process.env.OPENMILL_TMPDIR;

const VERSION_RE = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-rc\.(0|[1-9]\d*))?$/;

function parseVersion(raw) {
  const m = VERSION_RE.exec(String(raw).trim());
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    rc: m[4] === undefined ? null : Number(m[4]),
  };
}

function compareParsed(a, b) {
  if (a.major !== b.major) return Math.sign(a.major - b.major);
  if (a.minor !== b.minor) return Math.sign(a.minor - b.minor);
  if (a.patch !== b.patch) return Math.sign(a.patch - b.patch);
  if (a.rc === b.rc) return 0;
  if (a.rc === null) return 1;
  if (b.rc === null) return -1;
  return Math.sign(a.rc - b.rc);
}

function detectToken() {
  if (process.env.GITHUB_TOKEN) return process.env.GITHUB_TOKEN;
  if (process.env.GH_TOKEN) return process.env.GH_TOKEN;
  try {
    const out = execFileSync("gh", ["auth", "token"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return out || undefined;
  } catch {
    return undefined;
  }
}

async function fetchJson(url, headers, notFoundMessage) {
  const res = await fetch(url, { headers });
  if (res.status === 404 && notFoundMessage) {
    throw new Error(notFoundMessage);
  }
  if (!res.ok) {
    const detail = res.status === 403 ? " (rate limited? set GITHUB_TOKEN or run `gh auth login`)" : "";
    throw new Error(`GitHub API request failed (${res.status}) for ${url}${detail}`);
  }
  return res.json();
}

async function main() {
  const token = detectToken();
  const apiHeaders = {
    "User-Agent": "openmill-installer",
    Accept: "application/vnd.github+json",
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };

  let release;
  if (versionArg) {
    const tag = versionArg.startsWith("v") ? versionArg : `v${versionArg}`;
    release = await fetchJson(
      `https://api.github.com/repos/${repo}/releases/tags/${encodeURIComponent(tag)}`,
      apiHeaders,
    );
  } else if (prerelease) {
    const releases = await fetchJson(
      `https://api.github.com/repos/${repo}/releases?per_page=30`,
      apiHeaders,
    );
    let best = null;
    for (const r of releases) {
      if (r.draft) continue;
      const parsed = parseVersion(r.tag_name);
      if (!parsed) continue;
      if (!best || compareParsed(parsed, best.parsed) > 0) {
        best = { release: r, parsed };
      }
    }
    if (!best) {
      throw new Error(`No matching release found for ${repo}`);
    }
    release = best.release;
  } else {
    release = await fetchJson(
      `https://api.github.com/repos/${repo}/releases/latest`,
      apiHeaders,
      `${repo} has no stable release published yet. Rerun with --prerelease to install the latest release candidate, or --version <tag> to install a specific release.`,
    );
  }

  const version = String(release.tag_name).replace(/^v/, "");
  const currentPkgPath = path.join(home, "current", "package.json");
  if (!force && fs.existsSync(currentPkgPath)) {
    try {
      const currentPkg = JSON.parse(fs.readFileSync(currentPkgPath, "utf8"));
      if (currentPkg.version === version) {
        console.log(`openmill ${version} is already installed`);
        fs.writeFileSync(path.join(tmpDir, "already_installed"), version);
        return;
      }
    } catch {
      // Proceed with reinstall if current package.json is unreadable
    }
  }

  const assets = Array.isArray(release.assets) ? release.assets : [];
  const tarballName = `openmill-${version}.tar.gz`;
  const tarballAsset = assets.find((a) => a.name === tarballName);
  const sumsAsset = assets.find((a) => a.name === "SHA256SUMS");

  if (!tarballAsset) {
    throw new Error(`Release ${release.tag_name} is missing asset ${tarballName}`);
  }
  if (!sumsAsset) {
    throw new Error(`Release ${release.tag_name} is missing asset SHA256SUMS`);
  }

  const downloadHeaders = {
    "User-Agent": "openmill-installer",
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };

  console.log(`Downloading openmill ${version}...`);
  const [tarballRes, sumsRes] = await Promise.all([
    fetch(tarballAsset.browser_download_url, { headers: downloadHeaders }),
    fetch(sumsAsset.browser_download_url, { headers: downloadHeaders }),
  ]);

  if (!tarballRes.ok) {
    throw new Error(`Failed to download ${tarballName} (HTTP ${tarballRes.status})`);
  }
  if (!sumsRes.ok) {
    throw new Error(`Failed to download SHA256SUMS (HTTP ${sumsRes.status})`);
  }

  const tarballBuf = Buffer.from(await tarballRes.arrayBuffer());
  const sumsText = await sumsRes.text();

  let expectedHash = null;
  for (const line of sumsText.split(/\r?\n/)) {
    const match = /^([0-9a-fA-F]{64})\s+[* ]?(.+)$/.exec(line.trim());
    if (match && match[2].trim() === tarballName) {
      expectedHash = match[1].toLowerCase();
      break;
    }
  }

  if (!expectedHash) {
    throw new Error(`SHA256SUMS does not contain an entry for ${tarballName}`);
  }

  const actualHash = crypto.createHash("sha256").update(tarballBuf).digest("hex");
  if (actualHash !== expectedHash) {
    throw new Error(
      `SHA-256 mismatch for ${tarballName}: expected ${expectedHash}, got ${actualHash}`,
    );
  }

  fs.writeFileSync(path.join(tmpDir, "openmill.tar.gz"), tarballBuf);
  fs.writeFileSync(path.join(tmpDir, "version"), version);
}

main().catch((err) => {
  console.error(`Error: ${err.message}`);
  process.exit(1);
});
'

setup_complete() {
  OPENMILL_CONFIG="$OPENMILL_HOME/config.json" node -e '
try {
  const config = JSON.parse(require("node:fs").readFileSync(process.env.OPENMILL_CONFIG, "utf8"));
  process.exit(config.setupComplete === true ? 0 : 1);
} catch {
  process.exit(1);
}
'
}

if [ -f "$TMPDIR_WORK/already_installed" ]; then
  if setup_complete; then
    exit 0
  fi
  printf 'Setup did not finish last time. Resuming openmill install.\n'
else
  VERSION="$(cat "$TMPDIR_WORK/version")"
  mkdir -p "$OPENMILL_HOME/versions" "$OPENMILL_HOME/bin"

  STAGING_DIR="$OPENMILL_HOME/versions/.tmp-$VERSION-$$"
  mkdir -p "$STAGING_DIR"
  tar -xzf "$TMPDIR_WORK/openmill.tar.gz" -C "$STAGING_DIR"
  chmod +x "$STAGING_DIR/dist/bin/openmill.mjs"

  rm -rf "$OPENMILL_HOME/versions/$VERSION"
  mv "$STAGING_DIR" "$OPENMILL_HOME/versions/$VERSION"
  STAGING_DIR=""

  ln -sfn "$OPENMILL_HOME/versions/$VERSION" "$OPENMILL_HOME/current"
  ln -sfn "$OPENMILL_HOME/current/dist/bin/openmill.mjs" "$OPENMILL_HOME/bin/openmill"

  LOCAL_BIN="$HOME/.local/bin"
  if [ -d "$LOCAL_BIN" ] || case ":$PATH:" in *":$LOCAL_BIN:"*) true ;; *) false ;; esac; then
    mkdir -p "$LOCAL_BIN"
    ln -sfn "$OPENMILL_HOME/bin/openmill" "$LOCAL_BIN/openmill"
  fi

  if ! command -v openmill >/dev/null 2>&1; then
    printf '\nAdd openmill to your PATH:\n  export PATH="%s/bin:$PATH"\n\n' "$OPENMILL_HOME"
  fi
fi

if [ "$YES" = "1" ]; then
  "$OPENMILL_HOME/bin/openmill" install --yes
elif (exec < /dev/tty) 2>/dev/null; then
  "$OPENMILL_HOME/bin/openmill" install < /dev/tty
else
  "$OPENMILL_HOME/bin/openmill" install
fi
