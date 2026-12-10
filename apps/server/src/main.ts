import pkg from "../package.json" with { type: "json" };
import { runServerForeground } from "./index.ts";

await runServerForeground({
  version: pkg.version,
  log: (message) => console.error(message),
});
process.exit(0);
