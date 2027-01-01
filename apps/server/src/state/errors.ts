export type StateErrorStatus = 400 | 404 | 409;

export class StateApiError extends Error {
  readonly status: StateErrorStatus;

  constructor(status: StateErrorStatus, message: string) {
    super(message);
    this.status = status;
  }
}
