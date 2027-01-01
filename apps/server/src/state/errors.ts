import { validator } from "hono/validator";
import type { z } from "zod";

export type StateErrorStatus = 400 | 404 | 409;

export class StateApiError extends Error {
  readonly status: StateErrorStatus;

  constructor(status: StateErrorStatus, message: string) {
    super(message);
    this.status = status;
  }
}

function formatIssues(error: z.ZodError): string {
  return error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ");
}

export function validate<Target extends "json" | "query" | "param", T extends z.ZodType>(
  target: Target,
  schema: T,
) {
  return validator(target, (value, c) => {
    const parsed = schema.safeParse(value);

    return parsed.success
      ? (parsed.data as z.infer<T>)
      : c.json({ error: formatIssues(parsed.error) }, 400);
  });
}
