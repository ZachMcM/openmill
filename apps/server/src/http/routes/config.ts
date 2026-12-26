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
import type { Mill } from "../../mill/index.ts";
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

export function configRoutes(mill: Mill) {
  return new Hono()
    .get("/", validate("query", configQuerySchema), async (c) => {
      const { repo } = c.req.valid("query");

      return c.json({
        config: mill.getConfig(),
        repo: repo === undefined ? undefined : await mill.getRepoConfig(repo),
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

          return c.json(
            await mill.setRepoConfig(repo, key, parsedValue(parseRepoConfigValue(key, value))),
          );
        }

        const key = globalKey(c.req.param("key"));

        return c.json(await mill.setConfig(key, parsedValue(parseConfigValue(key, value))));
      },
    )
    .delete("/:key", validate("query", configQuerySchema), async (c) => {
      const { repo } = c.req.valid("query");

      return c.json(
        repo === undefined
          ? await mill.setConfig(globalKey(c.req.param("key")), undefined)
          : await mill.setRepoConfig(repo, repoKey(c.req.param("key")), undefined),
      );
    });
}
