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
