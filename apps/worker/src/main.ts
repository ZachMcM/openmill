import pkg from "../package.json" with { type: "json" };
import { runWorkerForeground } from "./index.ts";

await runWorkerForeground({
  version: pkg.version,
  log: (message) => console.error(message),
});
process.exit(0);
