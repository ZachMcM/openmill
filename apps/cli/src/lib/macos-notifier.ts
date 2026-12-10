import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { hasCommand, run, runOrThrow } from "./system.ts";

const BUNDLE_ID = "dev.openmill.notifier";
const EXECUTABLE_NAME = "openmill-notify";
const ICON_FILE = "openmill.icns";

const ICON_SIZES: ReadonlyArray<readonly [number, string]> = [
  [16, "icon_16x16.png"],
  [32, "icon_16x16@2x.png"],
  [32, "icon_32x32.png"],
  [64, "icon_32x32@2x.png"],
  [128, "icon_128x128.png"],
  [256, "icon_128x128@2x.png"],
  [256, "icon_256x256.png"],
  [512, "icon_256x256@2x.png"],
  [512, "icon_512x512.png"],
  [1024, "icon_512x512@2x.png"],
];

export const MACOS_NOTIFIER_SWIFT_SOURCE = `import AppKit
import Foundation
import UserNotifications

struct Args {
  var title: String?
  var body: String?
  var group: String?
  var url: String?

  static func parse(_ arguments: [String]) -> Args {
    var result = Args()
    var index = 1

    while index < arguments.count {
      let flag = arguments[index]

      if index + 1 < arguments.count {
        let value = arguments[index + 1]

        switch flag {
        case "--title":
          result.title = value
          index += 2
          continue
        case "--body":
          result.body = value
          index += 2
          continue
        case "--group":
          result.group = value
          index += 2
          continue
        case "--url":
          result.url = value
          index += 2
          continue
        default:
          break
        }
      }

      index += 1
    }

    return result
  }
}

final class AppDelegate: NSObject, NSApplicationDelegate, UNUserNotificationCenterDelegate {
  private let args = Args.parse(CommandLine.arguments)
  private var handledClick = false

  func applicationDidFinishLaunching(_ notification: Notification) {
    let center = UNUserNotificationCenter.current()
    center.delegate = self

    guard let title = args.title, let body = args.body else {
      DispatchQueue.main.asyncAfter(deadline: .now() + 2.0) { [weak self] in
        if self?.handledClick != true {
          NSApp.terminate(nil)
        }
      }
      return
    }

    let group = args.group ?? UUID().uuidString
    let url = args.url

    center.requestAuthorization(options: [.alert, .sound]) { granted, _ in
      guard granted else {
        DispatchQueue.main.async { NSApp.terminate(nil) }
        return
      }

      let content = UNMutableNotificationContent()
      content.title = title
      content.body = body
      content.sound = .default

      if let url = url {
        content.userInfo = ["url": url]
      }

      let request = UNNotificationRequest(identifier: group, content: content, trigger: nil)
      center.add(request) { _ in
        DispatchQueue.main.async { NSApp.terminate(nil) }
      }
    }
  }

  func userNotificationCenter(
    _ center: UNUserNotificationCenter,
    willPresent notification: UNNotification,
    withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
  ) {
    completionHandler([.banner, .sound])
  }

  func userNotificationCenter(
    _ center: UNUserNotificationCenter,
    didReceive response: UNNotificationResponse,
    withCompletionHandler completionHandler: @escaping () -> Void
  ) {
    handledClick = true

    if let raw = response.notification.request.content.userInfo["url"] as? String,
       let target = URL(string: raw) {
      NSWorkspace.shared.open(target)
    }

    completionHandler()
    DispatchQueue.main.async { NSApp.terminate(nil) }
  }
}

let app = NSApplication.shared
app.setActivationPolicy(.prohibited)
let delegate = AppDelegate()
app.delegate = delegate
app.run()
`;

export interface MacosNotifierOptions {
  appPath: string;
  hashPath: string;
  iconPath?: string;
}

export type MacosNotifierResult =
  | { status: "built" }
  | { status: "up-to-date" }
  | { status: "skipped"; note?: string };

function buildInfoPlist(includeIcon: boolean): string {
  const iconEntry = includeIcon
    ? `\n  <key>CFBundleIconFile</key>\n  <string>${ICON_FILE}</string>`
    : "";

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key>
  <string>${BUNDLE_ID}</string>
  <key>CFBundleName</key>
  <string>openmill</string>
  <key>CFBundleDisplayName</key>
  <string>openmill</string>
  <key>CFBundleExecutable</key>
  <string>${EXECUTABLE_NAME}</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>1.0</string>
  <key>CFBundleVersion</key>
  <string>1</string>
  <key>LSUIElement</key>
  <true/>${iconEntry}
</dict>
</plist>
`;
}

function computeHash(plist: string, iconBytes: Buffer | undefined): string {
  const hash = createHash("sha256");

  hash.update(MACOS_NOTIFIER_SWIFT_SOURCE);
  hash.update("\0");
  hash.update(plist);
  hash.update("\0");

  if (iconBytes) {
    hash.update(iconBytes);
  }

  return hash.digest("hex");
}

async function hasTool(name: string): Promise<boolean> {
  return (await run("which", [name])).ok;
}

async function generateIcns(iconPath: string, staging: string, outputPath: string): Promise<void> {
  const iconset = join(staging, "openmill.iconset");

  await mkdir(iconset, { recursive: true });

  for (const [size, filename] of ICON_SIZES) {
    await runOrThrow("sips", [
      "-z",
      String(size),
      String(size),
      iconPath,
      "--out",
      join(iconset, filename),
    ]);
  }

  await runOrThrow("iconutil", ["-c", "icns", iconset, "-o", outputPath]);
}

export async function ensureMacosNotifierApp({
  appPath,
  hashPath,
  iconPath,
}: MacosNotifierOptions): Promise<MacosNotifierResult> {
  if (process.platform !== "darwin") {
    return { status: "skipped" };
  }

  const [hasSwiftc, hasCodesign] = await Promise.all([hasCommand("swiftc"), hasTool("codesign")]);

  if (!hasSwiftc || !hasCodesign) {
    return {
      status: "skipped",
      note: "Install Xcode Command Line Tools (xcode-select --install) to enable macOS notifications.",
    };
  }

  const iconBytes = iconPath && existsSync(iconPath) ? await readFile(iconPath) : undefined;
  const includeIcon =
    iconBytes !== undefined && (await hasTool("sips")) && (await hasTool("iconutil"));
  const plist = buildInfoPlist(includeIcon);
  const hash = computeHash(plist, includeIcon ? iconBytes : undefined);
  const installedBinary = join(appPath, "Contents", "MacOS", EXECUTABLE_NAME);

  if (existsSync(installedBinary) && existsSync(hashPath)) {
    const existing = (await readFile(hashPath, "utf8")).trim();

    if (existing === hash) {
      return { status: "up-to-date" };
    }
  }

  await mkdir(dirname(appPath), { recursive: true });

  const staging = await mkdtemp(join(dirname(appPath), ".openmill-notifier-"));

  try {
    const bundle = join(staging, "Openmill.app");
    const contentsDir = join(bundle, "Contents");
    const macosDir = join(contentsDir, "MacOS");
    const resourcesDir = join(contentsDir, "Resources");
    const sourcePath = join(staging, "main.swift");
    const binaryPath = join(macosDir, EXECUTABLE_NAME);

    await mkdir(macosDir, { recursive: true });
    await mkdir(resourcesDir, { recursive: true });
    await writeFile(join(contentsDir, "Info.plist"), plist, "utf8");
    await writeFile(sourcePath, MACOS_NOTIFIER_SWIFT_SOURCE, "utf8");

    if (includeIcon && iconPath) {
      await generateIcns(iconPath, staging, join(resourcesDir, ICON_FILE));
    }

    await runOrThrow("swiftc", [
      "-O",
      "-framework",
      "AppKit",
      "-framework",
      "UserNotifications",
      sourcePath,
      "-o",
      binaryPath,
    ]);
    await runOrThrow("codesign", ["--force", "--deep", "--sign", "-", bundle]);

    await rm(appPath, { recursive: true, force: true });
    await rename(bundle, appPath);
    await writeFile(hashPath, `${hash}\n`, "utf8");
  } finally {
    await rm(staging, { recursive: true, force: true });
  }

  return { status: "built" };
}
