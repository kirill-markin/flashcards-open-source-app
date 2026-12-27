import { excludedActorIdsSqlLines } from "../../../../backend/src/reviewMetricsSql";
import { reviewEventCohorts, reviewEventPlatforms, runAdminQuery } from "../../adminApi";
import type { AdminAppConfig } from "../../config";
import type { AnalyticsFilterState } from "../../filters/analyticsFilters";
import {
  buildAppUiLanguagesActorIdsSqlLines,
  buildAppVersionsFilterSql,
  buildConnectionCountriesActorIdsSqlLines,
  buildEventPlatformsFilterSql,
  buildInPredicateSql,
  buildSubqueryMembershipSql,
  buildTrustedActorRowsFilterSql,
  buildUserCohortsFilterSql,
  isEveryUserCohortSelected,
} from "../../filters/filterSql";
import { escapeSqlStringLiteral } from "../../sql";
import { assertValidDateRange } from "../reportValues";
import { buildPathStepsSql } from "./activitySql";
import { isUserPathEventId, maxInactiveMinutes, maxUserPathEvents, userPathPresets, type UserPathEventId } from "./events";
import { parseUserPathsReport, type UserPathsReport } from "./result";
export type { UserPathCounts, UserPathNode, UserPathEdge, UserPathNextStep, UserPathsReport } from "./result";

export const userPathSessions = ["all", "first", "later"] as const;
export const userPathSignInStates = ["all", "guest", "signed-in"] as const;

export type UserPathsOptions = Readonly<{
  eventIds: ReadonlyArray<UserPathEventId>;
  sessions: (typeof userPathSessions)[number];
  signInState: (typeof userPathSignInStates)[number];
  collapseRepeats: boolean;
  crossSessions: boolean;
  inactiveMinutes: number;
}>;

export const defaultUserPathsOptions: UserPathsOptions = {
  eventIds: userPathPresets[0].eventIds,
  crossSessions: userPathPresets[0].crossSessions,
  inactiveMinutes: userPathPresets[0].inactiveMinutes,
  sessions: "all",
  signInState: "all",
  collapseRepeats: true,
};

function validateSelection(field: string, values: ReadonlyArray<string>, allowed: ReadonlyArray<string>): void {
  if (!Array.isArray(values) || new Set(values).size !== values.length
    || values.some((value) => !allowed.includes(value))) {
    throw new Error(`User paths requires distinct, supported ${field} values.`);
  }
}

function validateInputs(filters: AnalyticsFilterState, options: UserPathsOptions): void {
  assertValidDateRange(filters.dateRange, "User paths");
  validateSelection("platform", filters.eventPlatforms, reviewEventPlatforms);
  validateSelection("cohort", filters.userCohorts, reviewEventCohorts);
  for (const field of ["appVersions", "connectionCountries", "appUiLanguages"] as const) {
    if (!Array.isArray(filters[field]) || filters[field].some((value) => typeof value !== "string" || !value.trim())) {
      throw new Error(`User paths requires nonempty strings in ${field}.`);
    }
  }
  if (!userPathSessions.includes(options.sessions) || !userPathSignInStates.includes(options.signInState)
    || typeof options.collapseRepeats !== "boolean" || typeof options.crossSessions !== "boolean") {
    throw new Error("User paths requires valid session, sign-in and repeat settings.");
  }
  if (!Number.isInteger(options.inactiveMinutes) || options.inactiveMinutes < 1 || options.inactiveMinutes > maxInactiveMinutes) {
    throw new Error(`User paths requires a whole number of inactive minutes from 1 to ${maxInactiveMinutes}.`);
  }
  const { eventIds } = options;
  if (!Array.isArray(eventIds) || eventIds.length < 1 || eventIds.length > maxUserPathEvents
    || new Set(eventIds).size !== eventIds.length || !eventIds.every(isUserPathEventId)) {
    throw new Error(`User paths requires 1–${maxUserPathEvents} distinct events from the catalog.`);
  }
}

// Only narrowed filters need history. A selected date, platform or step must never promote a later
// launch to first. Tied first launches in different sessions cannot identify a unique first session.
function buildHistoryFilterSql(filters: AnalyticsFilterState, options: UserPathsOptions, rangeStart: string): string {
  const conditions: Array<string> = [];
  if (!isEveryUserCohortSelected(filters)) {
    conditions.push(buildUserCohortsFilterSql(
      `CASE WHEN first_launch_at < ${rangeStart} THEN 'returning'
        WHEN first_launch_at >= ${rangeStart} THEN 'new' END`,
      filters.userCohorts,
    ));
  }
  if (options.sessions === "first") conditions.push("launch_at = first_launch_at AND simultaneous_launches = 1");
  if (options.sessions === "later") conditions.push("entered_at > first_launch_at");

  if (options.signInState !== "all" || filters.appVersions.length > 0) {
    // All events at the earliest instant must agree with the selection, including on a guest upgrade.
    conditions.push("first_mismatch_at IS DISTINCT FROM entered_at");
  }
  if (conditions.length === 0) return "";

  const entryTrust = {
    all: "TRUE",
    guest: "trust_level = 'guest_client'",
    "signed-in": "trust_level = 'authenticated_client'",
  };
  const entryVersion = buildAppVersionsFilterSql("app_version", filters.appVersions);
  // IS TRUE keeps this an uncorrelated membership test. A join can re-scan all session
  // history per step when the planner underestimates the number of selected rows.
  return `AND ((event.actor_id, event.platform, event.session_id) IN (
    WITH sessions AS (
      SELECT actor_id, platform, session_id, MIN(occurred_at) AS entered_at,
        MIN(occurred_at) FILTER (WHERE event_name IN ('app_opened', 'screen_viewed')) AS launch_at,
        MIN(occurred_at) FILTER (WHERE (${entryTrust[options.signInState]} AND ${entryVersion}) IS NOT TRUE) AS first_mismatch_at
      FROM app_events
      GROUP BY actor_id, platform, session_id
    ), history AS (
      SELECT sessions.*,
        MIN(launch_at) OVER (PARTITION BY actor_id) AS first_launch_at,
        COUNT(*) OVER (PARTITION BY actor_id, launch_at) AS simultaneous_launches
      FROM sessions
    )
    SELECT actor_id, platform, session_id
    FROM history
    WHERE ${conditions.join("\n      AND ")}
  )) IS TRUE`;
}

export function buildUserPathsSql(filters: AnalyticsFilterState, options: UserPathsOptions): string {
  validateInputs(filters, options);
  const { dateRange, connectionCountries, appUiLanguages } = filters;
  const rangeStart = `(${escapeSqlStringLiteral(dateRange.from)}::date::timestamp AT TIME ZONE 'UTC')`;
  const rangeEnd = `LEAST(now(), ((${escapeSqlStringLiteral(dateRange.to)}::date + 1)::timestamp AT TIME ZONE 'UTC'))`;
  const country = connectionCountries.length === 0 ? "" : `AND ${buildSubqueryMembershipSql(
    "event.actor_id::text", buildConnectionCountriesActorIdsSqlLines(connectionCountries, dateRange),
  )}`;
  const language = appUiLanguages.length === 0 ? "" : `AND ${buildSubqueryMembershipSql(
    "event.actor_id::text", buildAppUiLanguagesActorIdsSqlLines(appUiLanguages, dateRange),
  )}`;

  const partition = options.crossSessions ? "actor_id" : "actor_id, platform, session_id";
  // Ambiguous instants break adjacency without discarding either side of the path.
  // A return exactly at the threshold comes immediately after the derived marker.
  const order = "occurred_at, (step = 'inactive') DESC";

  // Materialize the shared exclusions once. With narrow filters a nested loop can otherwise
  // repeat the entire automation history scan for every step.
  return `WITH excluded(actor_id) AS MATERIALIZED (
${excludedActorIdsSqlLines.join("\n")}
), app_events AS NOT MATERIALIZED (
  SELECT actor_id, platform, session_id::text AS session_id, occurred_at, trust_level, app_version, event_name,
    device_type, os_name,
    CASE WHEN event_name = 'screen_viewed' THEN 'screen:' || screen ELSE event_name END AS step
  FROM analytics.product_events_resolved
  WHERE origin = 'client' AND actor_id IS NOT NULL AND session_id IS NOT NULL
    AND platform IN ('ios', 'android', 'web') AND (platform <> 'web' OR app_version IS NOT NULL)
    AND ${buildTrustedActorRowsFilterSql("trust_level")}
    AND occurred_at < ${rangeEnd}
), ${buildPathStepsSql(options, rangeStart, rangeEnd)}, selected AS (
  SELECT actor_id, platform, session_id, occurred_at, step, returned
  FROM steps AS event
  WHERE session_id IS NOT NULL
    ${buildHistoryFilterSql(filters, options, rangeStart)}
    AND ${buildEventPlatformsFilterSql("event.platform", filters.eventPlatforms)}
    AND ${buildInPredicateSql("step", options.eventIds)}
    ${country}
    ${language}
    AND NOT EXISTS (SELECT 1 FROM excluded WHERE excluded.actor_id = event.actor_id::text)
), instants AS (
  SELECT selected.*,
    MIN(step) OVER instant <> MAX(step) OVER instant
      OR MIN(platform) OVER instant <> MAX(platform) OVER instant
      OR MIN(session_id) OVER instant <> MAX(session_id) OVER instant AS tied
  FROM selected
  WINDOW instant AS (PARTITION BY ${partition}, occurred_at, (step = 'inactive'))
), checked AS (
  SELECT instants.*,
    COUNT(*) FILTER (WHERE tied) OVER journey AS segment,
    LAG(CASE WHEN NOT tied THEN step END) OVER journey AS previous_step
  FROM instants
  WINDOW journey AS (PARTITION BY ${partition} ORDER BY ${order})
), paths AS (
  SELECT actor_id, platform, session_id, step, returned,
    LEAD(step) OVER path AS destination, LEAD(step, 2) OVER path AS next_step,
    EXTRACT(EPOCH FROM (LEAD(occurred_at) OVER path - occurred_at)) AS seconds
  FROM checked
  WHERE NOT tied${options.collapseRepeats ? " AND step IS DISTINCT FROM previous_step" : ""}
  WINDOW path AS (PARTITION BY ${partition}, segment ORDER BY ${order})
)
SELECT CASE WHEN GROUPING(step) = 1 THEN 'total'
    WHEN GROUPING(destination) = 1 THEN 'node'
    WHEN GROUPING(next_step) = 1 THEN 'edge' ELSE 'next' END AS kind,
  step, destination, next_step,
  COUNT(DISTINCT actor_id) AS people,
  COUNT(DISTINCT (actor_id, platform, session_id)) AS sessions,
  COUNT(*) AS occurrences,
  COUNT(DISTINCT actor_id) FILTER (WHERE destination IS NULL) AS last_people,
  COUNT(DISTINCT (actor_id, platform, session_id)) FILTER (WHERE destination IS NULL) AS last_sessions,
  COUNT(*) FILTER (WHERE destination IS NULL) AS last_occurrences,
  COUNT(DISTINCT actor_id) FILTER (WHERE returned) AS returned_people,
  percentile_cont(0.5) WITHIN GROUP (ORDER BY seconds) AS median_seconds,
  CASE WHEN GROUPING(step) = 1 THEN (
    SELECT COUNT(DISTINCT (actor_id, platform, session_id)) FROM checked WHERE tied
  ) END AS excluded_sessions
FROM paths
GROUP BY ROLLUP (step, destination, next_step)
HAVING GROUPING(destination) = 1 OR destination IS NOT NULL
ORDER BY step, destination, next_step`;
}

export async function loadUserPathsReport(
  config: AdminAppConfig,
  filters: AnalyticsFilterState,
  options: UserPathsOptions,
  signal: AbortSignal,
): Promise<UserPathsReport> {
  const response = await runAdminQuery(config, buildUserPathsSql(filters, options), signal);
  return parseUserPathsReport(response, options);
}
