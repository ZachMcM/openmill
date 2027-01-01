import { expect, it } from "vitest";
import {
  nextRemoteServerStep,
  type RemoteServerState,
  type RunningServer,
} from "./remote-server.ts";

function step(state: Partial<RemoteServerState>) {
  return nextRemoteServerStep({
    clientVersion: "1.2.0",
    protocolVersion: 1,
    installedVersion: "1.2.0",
    running: null,
    ...state,
  });
}

function server(
  version: string,
  protocolVersion: number | null = 1,
  otherWorkers: string[] = [],
): RunningServer {
  return { version, protocolVersion, otherWorkers };
}

it("installs a missing bundle before starting a server", () => {
  expect(step({ installedVersion: null })).toEqual({ action: "install" });
});

it("replaces a bundle that can't report its version", () => {
  expect(step({ installedVersion: "garbage" })).toEqual({ action: "install" });
});

it("starts an installed server without replacing an equal or newer bundle", () => {
  expect(step({})).toEqual({ action: "start" });
  expect(step({ installedVersion: "1.3.0" })).toEqual({ action: "start" });
});

it("installs before restarting an older server, even across protocol versions", () => {
  expect(step({ installedVersion: "1.1.0", running: server("1.1.0", 0) })).toEqual({
    action: "install",
  });
});

it("restarts an older server on a newer bundle that is already installed", () => {
  expect(step({ installedVersion: "1.3.0", running: server("1.1.0") })).toEqual({
    action: "restart",
    version: "1.1.0",
  });
});

it("treats a release as newer than its release candidate", () => {
  expect(
    step({
      installedVersion: "1.2.0-rc.1",
      running: server("1.2.0-rc.1"),
    }),
  ).toEqual({ action: "install" });
});

it("reuses a server on the same version", () => {
  expect(step({ running: server("1.2.0") })).toEqual({
    action: "reuse",
    version: "1.2.0",
    protocolVersion: 1,
  });
});

it("never replaces or restarts a newer server, even when its bundle is older or missing", () => {
  const running = server("1.3.0", 1, ["laptop"]);

  for (const installedVersion of [null, "1.1.0", "1.3.0"]) {
    expect(step({ installedVersion, running })).toEqual({
      action: "reuse",
      version: "1.3.0",
      protocolVersion: 1,
      warning: "server is newer (v1.3.0); run openmill update when convenient",
    });
  }
});

it("asks for a local update when a newer server speaks another protocol", () => {
  expect(() => step({ running: server("1.3.0", 2) })).toThrow(/openmill update/);
});

it("refuses to take over a pre-split daemon that owns its own jobs", () => {
  expect(() => step({ running: server("1.1.0", null) })).toThrow(/openmill server stop/);
});

it("keeps an older server while other workers use it", () => {
  for (const installedVersion of [null, "1.1.0", "1.2.0"]) {
    expect(step({ installedVersion, running: server("1.1.0", 1, ["desktop"]) })).toEqual({
      action: "reuse",
      version: "1.1.0",
      protocolVersion: 1,
      warning: expect.stringContaining("server is older (v1.1.0)"),
    });
  }
});

it("won't cut off other workers to replace an incompatible older server", () => {
  expect(() => step({ running: server("1.1.0", 0, ["desktop"]) })).toThrow(/desktop is still/);
});
