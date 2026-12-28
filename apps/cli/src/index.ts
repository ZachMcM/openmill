#!/usr/bin/env node
import * as p from "@clack/prompts";
import { Cancelled, fail } from "./lib/ui.ts";
import { createProgram } from "./program.ts";

try {
  await createProgram().parseAsync();
} catch (error) {
  if (error instanceof Cancelled) {
    p.cancel("Cancelled");
  } else {
    fail((error as Error).message);
  }

  process.exitCode = 1;
}
