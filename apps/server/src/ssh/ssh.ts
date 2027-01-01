import { homedir } from "node:os";
import { exec, type ExecOptions } from "../sys/exec.ts";

const SSH_FAILURE_EXIT_CODE = 255;

export interface SshOptions extends Pick<ExecOptions, "input" | "signal" | "timeoutMs"> {
  // Lets ssh ask about host keys and passwords on the terminal.
  interactive?: boolean;
}

// `--` keeps a target that starts with a dash from being read as an option.
export function sshArgs(
  target: string,
  { interactive = false, options = [] }: { interactive?: boolean; options?: string[] } = {},
): string[] {
  return [
    ...(interactive ? [] : ["-o", "BatchMode=yes"]),
    "-o",
    "ConnectTimeout=10",
    "-o",
    "RemoteCommand=none",
    // Forwarding failures are only logged at this level.
    "-o",
    "LogLevel=INFO",
    ...options,
    "--",
    target,
  ];
}

export async function runSsh(
  target: string,
  command: string,
  { interactive, input, signal, timeoutMs }: SshOptions,
): Promise<string> {
  const args = sshArgs(target, {
    interactive,
    options: ["-T", "-o", "ClearAllForwardings=yes"],
  });

  try {
    return await exec("ssh", [...args, command], homedir(), {
      input,
      signal,
      timeoutMs: interactive ? undefined : timeoutMs,
    });
  } catch (error) {
    const { code, detail, killed } = error as {
      code?: string | number;
      detail?: string;
      killed?: boolean;
    };

    if (signal?.aborted) {
      throw error;
    }

    if (code === "ENOENT") {
      throw new Error("ssh isn't installed or isn't on PATH", { cause: error });
    }

    if (killed) {
      throw new Error(`${target} took too long to respond over SSH`, { cause: error });
    }

    throw new Error(
      code === SSH_FAILURE_EXIT_CODE
        ? describeSshFailure(target, detail ?? "")
        : `a command failed on ${target}: ${detail ?? String(error)}`,
      { cause: error },
    );
  }
}

// sshd reports a socket it may not forward to the same way as one that is missing, so this only
// means forwarding is off when the server is known to be listening.
export function forwardingRefused(stderr: string): boolean {
  return /open failed: (administratively prohibited|connect failed)/i.test(stderr);
}

export function describeSshFailure(target: string, stderr: string): string {
  if (/REMOTE HOST IDENTIFICATION HAS CHANGED/i.test(stderr)) {
    return `the host key for ${target} changed; if you expected that, remove the old one with \`ssh-keygen -R\` and connect with \`ssh ${target}\``;
  }

  if (/Host key verification failed/i.test(stderr)) {
    return `the host key for ${target} isn't trusted yet; run \`ssh ${target}\` once to accept it`;
  }

  if (/Permission denied|Too many authentication failures/i.test(stderr)) {
    return `${target} refused the SSH login; openmill can't type a password, so set up an SSH key, ssh-agent, or Tailscale SSH`;
  }

  if (/cannot listen to port|remote port forwarding failed/i.test(stderr)) {
    return `a port that your SSH config forwards for ${target} is already in use; give openmill a Host entry without LocalForward or RemoteForward`;
  }

  // Refused channels are normal while the server restarts, so they never explain a lost connection.
  const detail = stderr
    .split("\n")
    .map((line) => line.trim())
    .findLast((line) => line !== "" && !/^channel \d+: open failed/.test(line));

  if (
    /Could not resolve hostname|Connection refused|timed out|No route to host|(Network|Host) is (unreachable|down)|not responding/i.test(
      stderr,
    )
  ) {
    return `can't reach ${target}: ${detail}`;
  }

  return detail ? `SSH to ${target} failed: ${detail}` : `the SSH connection to ${target} closed`;
}
