import { fileURLToPath } from "node:url";
import pkg from "../package.json" with { type: "json" };
import { runWorkerForeground } from "./index.ts";

await runWorkerForeground({
  version: pkg.version,
  // This file can't run the server.
  serverEntry: fileURLToPath(new URL("../../cli/src/index.ts", import.meta.url)),
  log: (message) => console.error(message),
});
process.exit(0);
