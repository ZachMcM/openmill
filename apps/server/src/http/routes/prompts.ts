import { configQuerySchema, promptParamSchema, promptSetSchema } from "@openmill/core";
import { Hono } from "hono";
import type { Mill } from "../../mill/index.ts";
import { validate } from "../validate.ts";

export function promptRoutes(mill: Mill) {
  return new Hono()
    .get(
      "/:kind",
      validate("param", promptParamSchema),
      validate("query", configQuerySchema),
      async (c) =>
        c.json(await mill.getPrompt(c.req.valid("param").kind, c.req.valid("query").repo)),
    )
    .put(
      "/:kind",
      validate("param", promptParamSchema),
      validate("query", configQuerySchema),
      validate("json", promptSetSchema),
      async (c) =>
        c.json(
          await mill.setPrompt(
            c.req.valid("param").kind,
            c.req.valid("json").value,
            c.req.valid("query").repo,
          ),
        ),
    )
    .delete(
      "/:kind",
      validate("param", promptParamSchema),
      validate("query", configQuerySchema),
      async (c) =>
        c.json(
          await mill.setPrompt(c.req.valid("param").kind, undefined, c.req.valid("query").repo),
        ),
    );
}
