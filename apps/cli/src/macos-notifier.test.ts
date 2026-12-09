import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ensureMacosNotifierApp } from "./macos-notifier.ts";
import { hasCommand, run, runOrThrow } from "./system.ts";

vi.mock("./system.ts", () => ({
  hasCommand: vi.fn<typeof hasCommand>(),
  run: vi.fn<typeof run>(),
  runOrThrow: vi.fn<typeof runOrThrow>(),
}));

const originalPlatform = process.platform;

let tempDir: string;
let appPath: string;
let hashPath: string;

function setPlatform(value: NodeJS.Platform): void {
  Object.defineProperty(process, "platform", { value, configurable: true });
}

beforeEach(() => {
  vi.mocked(hasCommand).mockReset();
  vi.mocked(run).mockReset();
  vi.mocked(runOrThrow).mockReset();
  tempDir = mkdtempSync(join(tmpdir(), "openmill-macos-notifier-test-"));
  appPath = join(tempDir, "Openmill.app");
  hashPath = join(tempDir, "Openmill.app.sha256");
});

afterEach(() => {
  setPlatform(originalPlatform);
  rmSync(tempDir, { recursive: true, force: true });
});

describe("ensureMacosNotifierApp", () => {
  it("skips on non-darwin platforms without running tools", async () => {
    setPlatform("linux");

    const result = await ensureMacosNotifierApp({ appPath, hashPath });

    expect(result).toEqual({ status: "skipped" });
    expect(hasCommand).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  it("skips with an xcode-select note when swiftc is unavailable", async () => {
    setPlatform("darwin");
    vi.mocked(hasCommand).mockResolvedValue(false);
    vi.mocked(run).mockResolvedValue({ ok: true, stdout: "", stderr: "" });

    const result = await ensureMacosNotifierApp({ appPath, hashPath });

    expect(result).toEqual({
      status: "skipped",
      note: "Install Xcode Command Line Tools (xcode-select --install) to enable macOS notifications.",
    });
    expect(runOrThrow).not.toHaveBeenCalled();
  });

  it("builds, signs, and caches the app bundle via SHA-256 hash", async () => {
    setPlatform("darwin");
    vi.mocked(hasCommand).mockResolvedValue(true);
    vi.mocked(run).mockResolvedValue({ ok: true, stdout: "", stderr: "" });
    vi.mocked(runOrThrow).mockImplementation(async (command, args) => {
      if (command === "swiftc") {
        const outputIndex = args.indexOf("-o");
        const binaryPath = args[outputIndex + 1] as string;

        writeFileSync(binaryPath, "fake-mach-o");
      }

      return "";
    });

    const first = await ensureMacosNotifierApp({ appPath, hashPath });

    expect(first).toEqual({ status: "built" });
    expect(existsSync(join(appPath, "Contents", "MacOS", "openmill-notify"))).toBe(true);

    const plist = readFileSync(join(appPath, "Contents", "Info.plist"), "utf8");

    expect(plist).toContain("<string>dev.openmill.notifier</string>");
    expect(plist).toContain("<string>openmill-notify</string>");
    expect(plist).toContain("<key>LSUIElement</key>");
    expect(plist).not.toContain("<key>CFBundleIconFile</key>");
    expect(existsSync(hashPath)).toBe(true);
    expect(vi.mocked(runOrThrow).mock.calls.map(([cmd]) => cmd)).toEqual(["swiftc", "codesign"]);

    vi.mocked(runOrThrow).mockClear();

    const second = await ensureMacosNotifierApp({ appPath, hashPath });

    expect(second).toEqual({ status: "up-to-date" });
    expect(runOrThrow).not.toHaveBeenCalled();
  });

  it("rebuilds when the stored hash does not match or the binary is missing", async () => {
    setPlatform("darwin");
    vi.mocked(hasCommand).mockResolvedValue(true);
    vi.mocked(run).mockResolvedValue({ ok: true, stdout: "", stderr: "" });
    vi.mocked(runOrThrow).mockImplementation(async (command, args) => {
      if (command === "swiftc") {
        const binaryPath = args[args.indexOf("-o") + 1] as string;

        writeFileSync(binaryPath, "fake-mach-o");
      }

      return "";
    });

    mkdirSync(join(appPath, "Contents", "MacOS"), { recursive: true });
    writeFileSync(join(appPath, "Contents", "MacOS", "openmill-notify"), "old");
    writeFileSync(hashPath, "stale-hash\n");

    const result = await ensureMacosNotifierApp({ appPath, hashPath });

    expect(result).toEqual({ status: "built" });
    expect(vi.mocked(runOrThrow)).toHaveBeenCalledTimes(2);
  });

  it("generates an icns icon when iconPath, sips, and iconutil are present", async () => {
    setPlatform("darwin");
    const iconPath = join(tempDir, "icon.png");

    writeFileSync(iconPath, "fake-png-bytes");
    vi.mocked(hasCommand).mockResolvedValue(true);
    vi.mocked(run).mockResolvedValue({ ok: true, stdout: "", stderr: "" });
    vi.mocked(runOrThrow).mockImplementation(async (command, args) => {
      if (command === "swiftc" || command === "iconutil") {
        const outputPath = args[args.indexOf("-o") + 1] as string;

        writeFileSync(outputPath, "fake-output");
      }

      return "";
    });

    const result = await ensureMacosNotifierApp({ appPath, hashPath, iconPath });

    expect(result).toEqual({ status: "built" });
    expect(existsSync(join(appPath, "Contents", "Resources", "openmill.icns"))).toBe(true);
    expect(readFileSync(join(appPath, "Contents", "Info.plist"), "utf8")).toContain(
      "<key>CFBundleIconFile</key>",
    );
  });
});
