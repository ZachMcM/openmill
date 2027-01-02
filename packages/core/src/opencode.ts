export interface OpenCodeModel {
  providerID: string;
  id: string;
  variant?: string;
}

// Reads OpenCode's provider/model#variant format. The model's own name can contain slashes.
export function parseOpenCodeModel(model: string | null): OpenCodeModel | undefined {
  const match = /^([^/#\s]+)\/([^#\s]+)(?:#([^#\s]+))?$/.exec(model ?? "");

  return match?.[1] && match[2]
    ? { providerID: match[1], id: match[2], ...(match[3] ? { variant: match[3] } : {}) }
    : undefined;
}

export function openCodeModelError(model: string | null): string {
  const problem = model ? `can't use the model "${model}"` : "needs a model for every job";

  return `OpenCode ${problem}. Pass one as --model <provider/model>, or set a default with openmill config set model <provider/model>. opencode models lists them`;
}

// Says why an agent can't run with a model. The other agents have a default and check the name
// themselves.
export function agentModelError(
  agent: string | null | undefined,
  model: string | null | undefined,
): string | undefined {
  return agent === "opencode" && !parseOpenCodeModel(model ?? null)
    ? openCodeModelError(model ?? null)
    : undefined;
}
