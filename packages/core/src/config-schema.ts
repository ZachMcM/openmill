import { AGENTS, LOCAL_SERVER, PUSH_MODES, RUNNERS } from "./config.ts";

const positiveInteger = { type: "integer", minimum: 1 } as const;
const nonEmptyString = { type: "string", minLength: 1 } as const;
const clearableString = { type: ["string", "null"], minLength: 1 } as const;
const pushMode = { enum: PUSH_MODES } as const;

const promptsSchema = {
  type: "object",
  description: "Workflow instructions that replace the default prompts.",
  properties: {
    feature: { ...nonEmptyString, description: "Instructions for feature runs." },
    followup: { ...nonEmptyString, description: "Instructions for review and CI follow-ups." },
  },
  additionalProperties: false,
} as const;

const overridableProperties = {
  runner: {
    enum: RUNNERS,
    description:
      "Where new jobs run. The global agent, model, and effort are ignored when the global runner is missing.",
  },
  agent: {
    enum: [...AGENTS, null],
    description:
      "Default agent for new jobs. Without one, each job has to name its agent. Null clears an inherited one. A repo that changes it doesn't inherit the global model or effort.",
  },
  model: {
    ...clearableString,
    description:
      "Default model for new jobs, passed as is to the agent. OpenCode needs one, as provider/model. Null clears an inherited one. A repo that changes only this keeps the global effort.",
  },
  effort: {
    ...clearableString,
    description: "Default effort for new jobs. Null clears an inherited one.",
  },
  concurrency: { ...positiveInteger, description: "Jobs that can run at once." },
  trusted_bots: {
    type: "array",
    items: { type: "string" },
    description: "Bot logins whose reviews count.",
  },
  review_push: {
    ...pushMode,
    description: "Push mode for review follow-ups and conflict runs.",
  },
  ci_push: { ...pushMode, description: "Push mode for CI follow-ups." },
  followup_attempts: {
    ...positiveInteger,
    description: "Follow-up runs on the same problem before the job needs you.",
  },
  prompts: promptsSchema,
} as const;

export const CONFIG_JSON_SCHEMA = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  title: "openmill config",
  type: "object",
  properties: {
    $schema: { type: "string" },
    setupComplete: { type: "boolean", description: "Whether openmill install finished." },
    workerName: {
      ...nonEmptyString,
      description: "Friendly name for this machine. Defaults to the cleaned hostname.",
    },
    activeServer: {
      ...nonEmptyString,
      description: `Active server profile name, or "${LOCAL_SERVER}".`,
    },
    servers: {
      type: "object",
      description: "Configured remote SSH server profiles keyed by profile name.",
      propertyNames: {
        pattern: "^[a-z0-9][a-z0-9_-]*$",
        not: { const: LOCAL_SERVER },
      },
      additionalProperties: {
        type: "object",
        properties: {
          ssh: { ...nonEmptyString, description: "SSH target (for example user@host)." },
        },
        required: ["ssh"],
        additionalProperties: false,
      },
    },
    ...overridableProperties,
    notify_desktop: { type: "boolean", description: "Send desktop notifications." },
    repos: {
      type: "object",
      description: "Overrides keyed by absolute repo path.",
      propertyNames: { pattern: "^/" },
      additionalProperties: {
        type: "object",
        properties: {
          base: { ...nonEmptyString, description: "Base branch for jobs with no dependency." },
          rex_worktree_setup: {
            ...nonEmptyString,
            description:
              "Shell command that sets up each new Rex worktree before the agent starts.",
          },
          ...overridableProperties,
        },
        additionalProperties: false,
      },
    },
  },
  additionalProperties: false,
} as const;
