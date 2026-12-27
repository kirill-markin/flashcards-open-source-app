import { readSingleParam } from "../../filters/analyticsFiltersUrl";

export const agentSurfaces = ["mcp", "agent_rest", "ai_chat", "unknown"] as const;
export type AgentSurface = (typeof agentSurfaces)[number];
export const surfaceLabels: Readonly<Record<AgentSurface, string>> = {
  mcp: "MCP",
  agent_rest: "REST",
  ai_chat: "In-app AI",
  unknown: "Unknown",
};

export function parseSurface(value: string): AgentSurface {
  const surface = agentSurfaces.find((key) => key === value);
  if (!surface) throw new Error(`Unknown agent surface ${value}.`);
  return surface;
}

export const agentOrigins = ["server", "backfill"] as const;
export const breakdowns = ["tool", "client", "plugin", "outcome", "error", "sql", "guide"] as const;
export type Breakdown = (typeof breakdowns)[number];
export type AgentControls = Readonly<{
  surface: AgentSurface | null;
  origin: (typeof agentOrigins)[number] | null;
  drilldown: Readonly<{ field: Breakdown; value: string }> | null;
}>;

export function parseAgentControls(params: URLSearchParams): AgentControls {
  const field = breakdowns.find((key) => key === readSingleParam(params, "agent-field"));
  const value = readSingleParam(params, "agent-value");
  return {
    surface: agentSurfaces.find((key) => key === readSingleParam(params, "agent-surface")) ?? null,
    origin: agentOrigins.find((key) => key === readSingleParam(params, "agent-origin")) ?? null,
    drilldown: field && value && value.length <= 512 && !value.includes("\0") ? { field, value } : null,
  };
}

export function withAgentControlSearchParams(params: URLSearchParams, controls: AgentControls): URLSearchParams {
  const next = new URLSearchParams(params);
  const values = {
    "agent-surface": controls.surface,
    "agent-origin": controls.origin,
    "agent-field": controls.drilldown?.field ?? null,
    "agent-value": controls.drilldown?.value ?? null,
  };
  for (const [key, value] of Object.entries(values)) {
    if (value === null) next.delete(key);
    else next.set(key, value);
  }
  return next;
}
