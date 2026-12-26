import { homedir } from "node:os";
import { errorDetail, exec } from "../../sys/exec.ts";

const APP_BINARY = "/Applications/Rex.app/Contents/Helpers/Rex Server.rex/Contents/MacOS/rex";

const NOT_FOUND_EXIT_CODE = 3;

export interface RexBinary {
  path: string;
  version: string;
}

export interface RexCallOptions {
  input?: string;
  startServer?: boolean;
}

export type Rex = (args: string[], options?: RexCallOptions) => Promise<string>;

// The daemon may have started inside a Rex tab, whose REX_* variables point commands at that tab.
function rexEnv(): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith("REX_")),
  );
}

export async function findRex(): Promise<RexBinary | undefined> {
  for (const path of ["rex", APP_BINARY]) {
    const stdout = await exec(path, ["version"], homedir(), { env: rexEnv() }).catch(() => "");
    const version = /^rex (\d\S*)/.exec(stdout)?.[1];

    if (version) {
      return { path, version };
    }
  }

  return undefined;
}

export async function requireRex(): Promise<RexBinary> {
  const binary = await findRex();

  if (!binary) {
    throw new Error(
      "Rex isn't installed or isn't responding; install Rex.app in /Applications or put `rex` on PATH",
    );
  }

  return binary;
}

export function createRex(server: string | undefined): Rex {
  let binary: RexBinary | undefined;

  return async (args, { input, startServer = false } = {}) => {
    binary ??= await requireRex();

    const flags = [...(server ? ["-S", server] : []), `--autostart=${startServer}`];

    try {
      return await exec(binary.path, [...flags, ...args], homedir(), { env: rexEnv(), input });
    } catch (error) {
      // The exec message repeats every argument, which can include the whole prompt.
      const detail = errorDetail(error);

      throw Object.assign(new Error(`rex ${args[0]} failed: ${detail}`, { cause: error }), {
        detail,
        code: (error as { code?: unknown }).code,
      });
    }
  };
}

export function isNotFound(error: unknown): boolean {
  return (
    (error as { code?: unknown }).code === NOT_FOUND_EXIT_CODE &&
    /not found/i.test(errorDetail(error))
  );
}
