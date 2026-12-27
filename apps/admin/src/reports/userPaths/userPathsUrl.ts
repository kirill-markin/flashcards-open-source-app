import { parseAcceptedMinimumCount } from "../../filters/analyticsFilters";
import { readListParam, readSingleParam } from "../../filters/analyticsFiltersUrl";
import { isUserPathEventId, maxInactiveMinutes, maxUserPathEvents, type UserPathEventId } from "./events";
import {
  defaultUserPathsOptions,
  userPathSessions,
  userPathSignInStates,
  type UserPathCounts,
  type UserPathEdge,
  type UserPathsOptions,
} from "./query";

export const userPathMetrics = ["people", "sessions", "occurrences"] as const satisfies ReadonlyArray<keyof UserPathCounts>;

export type UserPathsControls = Readonly<{
  options: UserPathsOptions;
  metric: (typeof userPathMetrics)[number];
  minimum: number;
  nodeId: UserPathEventId | null;
  edge: Pick<UserPathEdge, "from" | "to"> | null;
}>;

export function parseUserPathsControls(params: URLSearchParams): UserPathsControls {
  const events = readListParam(params, "steps");
  const validSteps = events && events.length > 0 && events.length <= maxUserPathEvents && events.every(isUserPathEventId);
  const eventIds = validSteps ? events : defaultUserPathsOptions.eventIds;
  const scope = readSingleParam(params, "scope");
  // Preserve old shared links with explicit client steps. New custom selections always name their scope.
  const legacySteps = validSteps && !eventIds.includes("inactive") && !eventIds.includes("review_answered");
  const crossSessions = scope === "person" || (scope !== "session" && !legacySteps && defaultUserPathsOptions.crossSessions);
  const minutes = parseAcceptedMinimumCount(readSingleParam(params, "inactive-minutes") ?? "");
  const nodeId = eventIds.find((id) => id === readSingleParam(params, "node")) ?? null;
  const pair = readSingleParam(params, "edge")?.split(",");
  const from = eventIds.find((id) => id === pair?.[0]);
  const to = eventIds.find((id) => id === pair?.[1]);
  const collapseRepeats = readSingleParam(params, "repeats") !== "keep";
  const edge = pair?.length === 2 && from && to && (from !== to || !collapseRepeats) ? { from, to } : null;
  return {
    options: {
      eventIds,
      crossSessions,
      inactiveMinutes: minutes !== undefined && minutes <= maxInactiveMinutes ? minutes : defaultUserPathsOptions.inactiveMinutes,
      sessions: userPathSessions.find((value) => value === readSingleParam(params, "sessions"))
        ?? defaultUserPathsOptions.sessions,
      signInState: userPathSignInStates.find((value) => value === readSingleParam(params, "sign-in"))
        ?? defaultUserPathsOptions.signInState,
      collapseRepeats,
    },
    metric: userPathMetrics.find((value) => value === readSingleParam(params, "metric")) ?? "people",
    minimum: parseAcceptedMinimumCount(readSingleParam(params, "minimum") ?? "") ?? 1,
    nodeId: edge === null || nodeId === edge.to ? nodeId : edge.from,
    edge,
  };
}

export function withUserPathsControlSearchParams(
  params: URLSearchParams,
  controls: UserPathsControls,
): URLSearchParams {
  const next = new URLSearchParams(params);
  const { options, metric, minimum, nodeId, edge } = controls;
  const selected = options.eventIds.join(",");
  const steps = selected === defaultUserPathsOptions.eventIds.join(",") ? null : selected;
  const defaultScope = steps === null && options.crossSessions === defaultUserPathsOptions.crossSessions;
  const values = {
    steps,
    scope: defaultScope ? null : options.crossSessions ? "person" : "session",
    "inactive-minutes": options.inactiveMinutes === defaultUserPathsOptions.inactiveMinutes ? null : String(options.inactiveMinutes),
    sessions: options.sessions === defaultUserPathsOptions.sessions ? null : options.sessions,
    "sign-in": options.signInState === defaultUserPathsOptions.signInState ? null : options.signInState,
    repeats: options.collapseRepeats ? null : "keep",
    metric: metric === "people" ? null : metric,
    minimum: minimum === 1 ? null : String(minimum),
    node: nodeId,
    edge: edge === null ? null : `${edge.from},${edge.to}`,
  };
  for (const [key, value] of Object.entries(values)) {
    if (value === null) next.delete(key);
    else next.set(key, value);
  }
  return next;
}
