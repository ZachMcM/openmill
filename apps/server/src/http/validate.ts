import { validator } from "hono/validator";
import type { z } from "zod";
import { gitRoot } from "../sys/git.ts";

type ErrorStatus = 400 | 404 | 409 | 503;

export class ApiError extends Error {
  readonly status: ErrorStatus;

  constructor(status: ErrorStatus, message: string) {
    super(message);
    this.status = status;
  }
}

export async function repoRoot(repo: string): Promise<string> {
  try {
    return await gitRoot(repo);
  } catch {
    throw new ApiError(400, `${repo} is not inside a git repository`);
  }
}

function issues(error: z.ZodError): string {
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
      : c.json({ error: issues(parsed.error) }, 400);
  });
}
