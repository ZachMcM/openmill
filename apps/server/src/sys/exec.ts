import { execFile } from "node:child_process";

export interface ExecOptions {
  env?: NodeJS.ProcessEnv;
  input?: string | Buffer;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export function exec(
  command: string,
  args: string[],
  cwd: string,
  { env, input, signal, timeoutMs }: ExecOptions = {},
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      command,
      args,
      { cwd, env, signal, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) {
          const detail = stderr.trim() || stdout.trim() || error.message;

          reject(
            Object.assign(new Error(`${command} ${args.join(" ")} failed: ${detail}`), {
              detail,
              code: error.code,
              killed: error.killed,
            }),
          );
        } else {
          resolve(stdout);
        }
      },
    );

    if (input !== undefined) {
      child.stdin?.on("error", () => {});
      child.stdin?.end(input);
    }
  });
}

export function errorDetail(error: unknown): string {
  return (error as { detail?: string }).detail ?? String(error);
}
