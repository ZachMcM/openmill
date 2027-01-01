import { expect, it } from "vitest";
import { nextRemoteServerStep, type RemoteServerState } from "./remote-server.ts";

function step(state: Partial<RemoteServerState>) {
  return nextRemoteServerStep({
    clientVersion: "1.2.0",
    protocolVersion: 1,
    installedVersion: "1.2.0",
    running: null,
    ...state,
  });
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
  expect(
    step({ installedVersion: "1.1.0", running: { version: "1.1.0", protocolVersion: 0 } }),
  ).toEqual({ action: "install" });
});

it("restarts an older server on a newer bundle that is already installed", () => {
  expect(
    step({ installedVersion: "1.3.0", running: { version: "1.1.0", protocolVersion: 1 } }),
  ).toEqual({ action: "restart", version: "1.1.0" });
});

it("treats a release as newer than its release candidate", () => {
  expect(
    step({
      installedVersion: "1.2.0-rc.1",
      running: { version: "1.2.0-rc.1", protocolVersion: 1 },
    }),
  ).toEqual({ action: "install" });
});

it("reuses a server on the same version", () => {
  expect(step({ running: { version: "1.2.0", protocolVersion: 1 } })).toEqual({
    action: "reuse",
    version: "1.2.0",
    protocolVersion: 1,
  });
});

it("never replaces or restarts a newer server, even when its bundle is older or missing", () => {
  const running = { version: "1.3.0", protocolVersion: 1 };

  for (const installedVersion of [null, "1.1.0", "1.3.0"]) {
    expect(step({ installedVersion, running })).toEqual({
      action: "reuse",
      ...running,
      warning: "server is newer (v1.3.0); run openmill update when convenient",
    });
  }
});

it("asks for a local update when a newer server speaks another protocol", () => {
  expect(() => step({ running: { version: "1.3.0", protocolVersion: 2 } })).toThrow(
    /openmill update/,
  );
});

it("refuses to take over a pre-split daemon that owns its own jobs", () => {
  expect(() => step({ running: { version: "1.1.0", protocolVersion: null } })).toThrow(
    /openmill server stop/,
  );
});
