import { fileURLToPath } from "node:url";

export const VERIFY_SKILL = "openmill-verify";

export const verifySkillDir: string = fileURLToPath(
  new URL("../skills/openmill-verify", import.meta.url),
);

export const iconPath: string = fileURLToPath(new URL("../icon/openmill.png", import.meta.url));
