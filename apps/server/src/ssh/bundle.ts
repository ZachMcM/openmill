import { existsSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

// The standalone CLI file that runs the server on another machine.
export function locateBundle(entry = process.argv[1]): string {
  if (entry) {
    const path = realpathSync(entry);

    if (path.endsWith(".mjs")) {
      return path;
    }
  }

  const built = fileURLToPath(new URL("../../../cli/dist/bin/openmill.mjs", import.meta.url));

  if (!existsSync(built)) {
    throw new Error(
      `${built} is missing; run \`pnpm build\` before connecting to a remote server from source`,
    );
  }

  return built;
}
