import { configQuerySchema, promptParamSchema, promptSetSchema } from "@openmill/core";
import { Hono } from "hono";
import type { ConfigStore } from "../../sys/config-store.ts";
import { repoRoot, validate } from "../validate.ts";

function optionalRepoRoot(repo: string | undefined): Promise<string> | undefined {
  return repo === undefined ? undefined : repoRoot(repo);
}

export function promptRoutes(config: ConfigStore) {
  return new Hono()
    .get(
      "/:kind",
      validate("param", promptParamSchema),
      validate("query", configQuerySchema),
      async (c) =>
        c.json(
          config.getPrompt(
            c.req.valid("param").kind,
            await optionalRepoRoot(c.req.valid("query").repo),
          ),
        ),
    )
    .put(
      "/:kind",
      validate("param", promptParamSchema),
      validate("query", configQuerySchema),
      validate("json", promptSetSchema),
      async (c) =>
        c.json(
          await config.setPrompt(
            c.req.valid("param").kind,
            c.req.valid("json").value,
            await optionalRepoRoot(c.req.valid("query").repo),
          ),
        ),
    )
    .delete(
      "/:kind",
      validate("param", promptParamSchema),
      validate("query", configQuerySchema),
      async (c) =>
        c.json(
          await config.setPrompt(
            c.req.valid("param").kind,
            undefined,
            await optionalRepoRoot(c.req.valid("query").repo),
          ),
        ),
    );
}
