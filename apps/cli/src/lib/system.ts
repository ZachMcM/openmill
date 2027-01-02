import { execFile, spawn } from "node:child_process";
import { constants } from "node:os";

export async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];

  for await (const chunk of process.stdin) {
    chunks.push(chunk as Buffer);
  }

  return Buffer.concat(chunks).toString("utf8");
}

export interface RunResult {
  ok: boolean;
  stdout: string;
  stderr: string;
}

export function run(command: string, args: string[]): Promise<RunResult> {
  return new Promise((resolve) => {
    execFile(command, args, { maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      resolve({
        ok: !error,
        stdout: stdout.toString(),
        stderr: stderr.toString() || (error?.message ?? ""),
      });
    });
  });
}

export async function runOrThrow(command: string, args: string[]): Promise<string> {
  const result = await run(command, args);

  if (!result.ok) {
    throw new Error(`${command} ${args.join(" ")} failed: ${result.stderr.trim()}`);
  }

  return result.stdout;
}

export async function hasCommand(command: string): Promise<boolean> {
  return (await run(command, ["--version"])).ok;
}

export function runInherited(command: string, args: string[]): Promise<number> {
  return new Promise((resolve, reject) => {
    spawn(command, args, { stdio: "inherit" })
      .on("error", reject)
      .on("close", (code) => resolve(code ?? 1));
  });
}

// Hands the terminal to another program until it exits, and returns its exit status.
export function runAttached(
  command: string,
  args: string[],
  { cwd }: { cwd?: string } = {},
): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, stdio: "inherit" });
    const forward = (signal: NodeJS.Signals) => child.kill(signal);
    const handlers = [
      // The terminal sends these two to the child as well, which decides what they mean.
      ["SIGINT", () => {}],
      ["SIGQUIT", () => {}],
      ["SIGTERM", forward],
      ["SIGHUP", forward],
    ] as const;

    for (const [signal, handler] of handlers) {
      process.on(signal, handler);
    }

    const cleanUp = () => {
      for (const [signal, handler] of handlers) {
        process.off(signal, handler);
      }
    };

    child.once("error", (error) => {
      cleanUp();
      reject(new Error(`couldn't run ${command}: ${error.message}`));
    });
    child.once("close", (code, signal) => {
      cleanUp();
      resolve(code ?? (signal ? 128 + constants.signals[signal] : 1));
    });
  });
}

export function openUrl(url: string): Promise<void> {
  const parsed = new URL(url);

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(`refusing to open non-http URL: ${url}`);
  }

  const command = process.platform === "darwin" ? "open" : "xdg-open";

  return new Promise((resolve, reject) => {
    const child = spawn(command, [parsed.toString()], { stdio: "ignore" });

    child.once("error", (error) => reject(new Error(`${command} failed: ${error.message}`)));
    child.once("exit", (code) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`${command} exited with code ${code ?? 1}`));
      }
    });
  });
}
