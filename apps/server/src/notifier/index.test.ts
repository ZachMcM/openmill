import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_CONFIG } from "@openmill/core";
import type { Job } from "@openmill/db";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createNotify, notificationPayload } from "./index.ts";

vi.mock("node:child_process", () => ({
  execFile: vi.fn<typeof execFile>(),
}));

const job = {
  id: "add-login",
  repoPath: "/src/app",
  worktreePath: "/wt/add-login",
  state: "needs_input",
  prUrl: null,
  threadLink: null,
} as Job;

const reason = `Should "sessions" expire? It's unclear.\nMore detail here.`;
const payload = notificationPayload("needs_input", job, reason);
const body = `Should "sessions" expire? It's unclear. More detail here. Run openmill open add-login.`;
const platform = process.platform;

let tempDir: string;
let notifierApp: string;

function setPlatform(value: NodeJS.Platform): void {
  Object.defineProperty(process, "platform", { value, configurable: true });
}

function desktopCall(): { command: string; args: string[] } {
  const [command, args] = vi.mocked(execFile).mock.calls[0] as unknown as [string, string[]];

  return { command, args };
}

function createFakeNotifierApp(appPath: string): void {
  const macosDir = join(appPath, "Contents", "MacOS");

  mkdirSync(macosDir, { recursive: true });
  writeFileSync(join(macosDir, "openmill-notify"), "");
}

beforeEach(() => {
  vi.mocked(execFile).mockReset();
  tempDir = mkdtempSync(join(tmpdir(), "openmill-notifier-test-"));
  notifierApp = join(tempDir, "Openmill.app");
});

afterEach(() => {
  setPlatform(platform);
  rmSync(tempDir, { recursive: true, force: true });
});

describe("notificationPayload", () => {
  it("names the job and how to open its window", () => {
    expect(payload).toEqual({
      event: "needs_input",
      job: "add-login",
      reason,
      pr_url: null,
      thread_link: null,
      open: "openmill open add-login",
    });
  });
});

describe("desktop notifications", () => {
  it("invokes Openmill.app via open on darwin when the app bundle exists", () => {
    setPlatform("darwin");
    createFakeNotifierApp(notifierApp);

    createNotify({ log: () => {}, notifierApp })(
      { ...payload, pr_url: "https://github.com/o/r/pull/42" },
      DEFAULT_CONFIG,
    );

    expect(desktopCall()).toEqual({
      command: "open",
      args: [
        "-n",
        "-g",
        "-a",
        notifierApp,
        "--args",
        "--title",
        "openmill: add-login needs input",
        "--body",
        body,
        "--group",
        "openmill-add-login",
        "--url",
        "https://github.com/o/r/pull/42",
      ],
    });
  });

  it("omits --url on darwin when pr_url is null", () => {
    setPlatform("darwin");
    createFakeNotifierApp(notifierApp);

    createNotify({ log: () => {}, notifierApp })(payload, DEFAULT_CONFIG);

    expect(desktopCall().args).not.toContain("--url");
  });

  it("opens the T3 Code thread when there is no PR yet", () => {
    setPlatform("darwin");
    createFakeNotifierApp(notifierApp);

    createNotify({ log: () => {}, notifierApp })(
      { ...payload, thread_link: "https://app.t3.codes/threads/p/t-1" },
      DEFAULT_CONFIG,
    );

    expect(desktopCall().args.slice(-2)).toEqual(["--url", "https://app.t3.codes/threads/p/t-1"]);
  });

  it("silently no-ops on darwin when Openmill.app is not installed", () => {
    setPlatform("darwin");

    createNotify({ log: () => {}, notifierApp })(payload, DEFAULT_CONFIG);

    expect(execFile).not.toHaveBeenCalled();
  });

  it("passes -a openmill and title/body to notify-send on linux", () => {
    setPlatform("linux");
    createNotify({ log: () => {}, notifierApp })(payload, DEFAULT_CONFIG);

    expect(desktopCall()).toEqual({
      command: "notify-send",
      args: ["-a", "openmill", "--", "openmill: add-login needs input", body],
    });
  });

  it("passes -i iconPath to notify-send on linux when the icon exists", () => {
    setPlatform("linux");
    const iconPath = join(tempDir, "icon.png");

    writeFileSync(iconPath, "png");
    createNotify({ log: () => {}, notifierApp, iconPath })(payload, DEFAULT_CONFIG);

    expect(desktopCall()).toEqual({
      command: "notify-send",
      args: ["-a", "openmill", "-i", iconPath, "--", "openmill: add-login needs input", body],
    });
  });

  it("skips desktop notifications when notify_desktop is false", () => {
    setPlatform("linux");
    createNotify({ log: () => {}, notifierApp })(payload, {
      ...DEFAULT_CONFIG,
      notify_desktop: false,
    });

    expect(execFile).not.toHaveBeenCalled();
  });

  it("keeps the open hint when it shortens a long reason", () => {
    setPlatform("linux");
    createNotify({ log: () => {}, notifierApp })(
      { ...payload, reason: "x".repeat(500) },
      DEFAULT_CONFIG,
    );

    const shown = desktopCall().args.at(-1) ?? "";

    expect(shown.length).toBeLessThanOrEqual(200);
    expect(shown).toMatch(/x… Run openmill open add-login\.$/);
  });

  it("logs a missing command once and stops trying", async () => {
    setPlatform("linux");
    vi.mocked(execFile).mockImplementation(((...args: unknown[]) => {
      const callback = args.at(-1) as (error: Error) => void;

      callback(Object.assign(new Error("spawn notify-send ENOENT"), { code: "ENOENT" }));
    }) as unknown as typeof execFile);

    const log = vi.fn<(message: string) => void>();
    const notify = createNotify({ log, notifierApp });

    notify(payload, DEFAULT_CONFIG);
    notify(payload, DEFAULT_CONFIG);
    await vi.waitFor(() => expect(log).toHaveBeenCalledTimes(1));

    expect(execFile).toHaveBeenCalledTimes(1);
  });
});
