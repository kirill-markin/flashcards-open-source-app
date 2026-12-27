import { readSingleParam } from "../../filters/analyticsFiltersUrl";

export const mcpFilterFields = ["user", "client", "tool", "plugin", "outcome", "error", "origin"] as const;
export type McpFilterField = (typeof mcpFilterFields)[number];
export type McpFilters = Readonly<Record<McpFilterField, string | null>>;
export type McpFilterOptions = Readonly<Record<McpFilterField, ReadonlyArray<Readonly<{
  value: string;
  label: string;
}>>>>;

export const emptyMcpFilters: McpFilters = {
  user: null, client: null, tool: null, plugin: null, outcome: null, error: null, origin: null,
};

function filterValue(field: McpFilterField, value: string | null | undefined): string | null {
  if (!value || value.trim() === "" || value.length > 512 || value.includes("\0") || value.includes("@")) return null;
  if (field === "origin" && value !== "server" && value !== "backfill") return null;
  return value;
}

export function parseMcpFilters(params: URLSearchParams): McpFilters {
  const filters = { ...emptyMcpFilters };
  for (const field of mcpFilterFields) {
    filters[field] = filterValue(field, readSingleParam(params, `mcp-${field}`));
  }
  return filters;
}

export function withMcpFilterSearchParams(params: URLSearchParams, filters: McpFilters): URLSearchParams {
  const next = new URLSearchParams(params);
  for (const field of mcpFilterFields) {
    const key = `mcp-${field}`;
    const value = filterValue(field, filters[field]);
    if (value === null) next.delete(key);
    else next.set(key, value);
  }
  return next;
}
