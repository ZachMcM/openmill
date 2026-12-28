import {
  configQuerySchema,
  configSetSchema,
  isAgent,
  isConfigKey,
  isRepoConfigKey,
  parseConfigValue,
  parseRepoConfigValue,
  unknownConfigKey,
  unsupportedAgent,
  type ParsedValue,
  type RunnerName,
} from "@openmill/core";
import { Hono } from "hono";
import type { ConfigStore } from "../../sys/config-store.ts";
import { ApiError, repoRoot, validate } from "../validate.ts";

function repoKey(key: string) {
  if (!isRepoConfigKey(key)) {
    throw new ApiError(400, `${key} can't be set per repo`);
  }

  return key;
}

function globalKey(key: string) {
  if (!isConfigKey(key)) {
    throw new ApiError(400, unknownConfigKey(key));
  }

  return key;
}

function parsedValue<T>(result: ParsedValue<T>): T {
  if (!result.ok) {
    throw new ApiError(400, result.error);
  }

  return result.value;
}

// T3 Code takes any provider instance ID, but Rex can only start the agents it knows.
function checkAgent(key: string, value: unknown, runner: RunnerName): void {
  if (key !== "agent" || runner !== "rex" || value === null) {
    return;
  }

  const agent = String(value);

  if (!isAgent(agent)) {
    throw new ApiError(400, unsupportedAgent(agent));
  }
}

export function configRoutes(config: ConfigStore) {
  return new Hono()
    .get("/", validate("query", configQuerySchema), async (c) => {
      const { repo } = c.req.valid("query");

      return c.json({
        config: config.get(),
        repo: repo === undefined ? undefined : config.getRepo(await repoRoot(repo)),
      });
    })
    .put(
      "/:key",
      validate("query", configQuerySchema),
      validate("json", configSetSchema),
      async (c) => {
        const { repo } = c.req.valid("query");
        const { value } = c.req.valid("json");

        if (repo !== undefined) {
          const key = repoKey(c.req.param("key"));
          const parsed = parsedValue(parseRepoConfigValue(key, value));
          const repoPath = await repoRoot(repo);

          checkAgent(key, parsed, config.getRepo(repoPath).resolved.runner);

          return c.json({ config: await config.setRepo(repoPath, key, parsed) });
        }

        const key = globalKey(c.req.param("key"));
        const parsed = parsedValue(parseConfigValue(key, value));

        checkAgent(key, parsed, config.get().runner);

        return c.json({ config: await config.set(key, parsed) });
      },
    )
    .delete("/:key", validate("query", configQuerySchema), async (c) => {
      const { repo } = c.req.valid("query");

      if (repo !== undefined) {
        const key = repoKey(c.req.param("key"));

        return c.json({ config: await config.setRepo(await repoRoot(repo), key, undefined) });
      }

      return c.json({ config: await config.set(globalKey(c.req.param("key")), undefined) });
    });
}
