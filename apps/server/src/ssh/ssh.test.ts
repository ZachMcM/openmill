import { expect, it } from "vitest";
import { describeSshFailure, sshArgs } from "./ssh.ts";

it("never lets ssh read the target as an option", () => {
  const args = sshArgs("-oProxyCommand=evil", { options: ["-N"] });

  expect(args.slice(-2)).toEqual(["--", "-oProxyCommand=evil"]);
});

it("tells a changed host key apart from an unknown one", () => {
  const changed = [
    "@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @",
    "Host key verification failed.",
  ].join("\n");

  expect(describeSshFailure("me@box", changed)).toContain("changed");
  expect(describeSshFailure("me@box", "Host key verification failed.")).toContain(
    "run `ssh me@box` once",
  );
});

it("explains common failures and falls back to the last line of output", () => {
  expect(describeSshFailure("box", "me@box: Permission denied (publickey).")).toContain("SSH key");
  expect(
    describeSshFailure("box", "ssh: connect to host box port 22: Connection refused"),
  ).toContain("can't reach box");
  expect(describeSshFailure("box", "channel 2: open failed: connect failed: open failed\n")).toBe(
    "the SSH connection to box closed",
  );
  expect(
    describeSshFailure("box", "channel_setup_fwd_listener_tcpip: cannot listen to port: 8080"),
  ).toContain("LocalForward");
  expect(describeSshFailure("box", "a banner\nsomething odd\n")).toBe(
    "SSH to box failed: something odd",
  );
});
