import {
  configQuerySchema,
  configSetSchema,
  isConfigKey,
  isRepoConfigKey,
  parseConfigValue,
  parseRepoConfigValue,
  unknownConfigKey,
  type ParsedValue,
} from "@openmill/core";
import { Hono } from "hono";
import type { ConfigStore } from "../../sys/config-store.ts";
import { ApiError, validate } from "../validate.ts";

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

export function configRoutes(config: ConfigStore) {
  return new Hono()
    .get("/", validate("query", configQuerySchema), async (c) => {
      const { repo } = c.req.valid("query");

      return c.json({
        config: config.get(),
        repo: repo === undefined ? undefined : await config.getRepo(repo),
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

          return c.json({
            config: await config.setRepo(repo, key, parsedValue(parseRepoConfigValue(key, value))),
          });
        }

        const key = globalKey(c.req.param("key"));

        return c.json({ config: await config.set(key, parsedValue(parseConfigValue(key, value))) });
      },
    )
    .delete("/:key", validate("query", configQuerySchema), async (c) => {
      const { repo } = c.req.valid("query");

      return c.json({
        config:
          repo === undefined
            ? await config.set(globalKey(c.req.param("key")), undefined)
            : await config.setRepo(repo, repoKey(c.req.param("key")), undefined),
      });
    });
}
