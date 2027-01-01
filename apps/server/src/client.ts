// What the worker and CLI share with the state server. Nothing here may load SQLite.
export {
  ApiClientError,
  isConnectionError,
  probeStatus,
  snapshotMessageHandler,
  socketFetch,
  streamSocketSse,
  unwrapResponse,
} from "./http/transport.ts";
export { validate } from "./http/validate.ts";
export { createStateClient, type JobsStreamOptions, type StateClient } from "./state/client.ts";
export { acquirePidLock, listenUnixSocket, lockOwner } from "./sys/socket-lock.ts";
