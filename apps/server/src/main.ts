import pkg from "../package.json" with { type: "json" };
import { runStateServerForeground } from "./index.ts";

await runStateServerForeground({
  version: pkg.version,
  log: (message) => console.error(message),
});
process.exit(0);
