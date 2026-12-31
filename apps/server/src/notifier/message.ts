import { EVENT_LABELS, type NotificationPayload } from "./types.ts";

const BODY_LIMIT = 200;
const SESSION_LABEL_LIMIT = 80;

export function desktopTitle(payload: NotificationPayload): string {
  return `openmill: ${payload.job} ${EVENT_LABELS[payload.event]}`;
}

export function desktopBody(payload: NotificationPayload): string {
  const label = payload.session_label?.trim();
  const labelChars = label ? [...label] : [];
  const shortLabel =
    labelChars.length > SESSION_LABEL_LIMIT
      ? `${labelChars
          .slice(0, SESSION_LABEL_LIMIT - 1)
          .join("")
          .trimEnd()}…`
      : label;
  const hint = shortLabel ? `In ${shortLabel}.` : `Run ${payload.show}.`;
  const limit = BODY_LIMIT - hint.length - 1;
  const reason = payload.reason?.replace(/\s+/g, " ").trim() ?? "";
  const clipped =
    limit <= 1 ? "" : reason.length > limit ? `${reason.slice(0, limit - 1).trimEnd()}…` : reason;

  return clipped ? `${clipped} ${hint}` : hint;
}
