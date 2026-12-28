import { defineConfig } from "tsdown";

const assets = "../../packages/assets";

export default defineConfig({
  entry: { "bin/openmill": "src/index.ts" },
  platform: "node",
  target: "node24",
  format: "esm",
  deps: { alwaysBundle: [/^[^.]/], onlyBundle: false },
  copy: [
    `${assets}/icon`,
    { from: "../../README.md", to: "." },
    { from: "../../skills/openmill/SKILL.md", to: "dist/skills/openmill" },
  ],
});
