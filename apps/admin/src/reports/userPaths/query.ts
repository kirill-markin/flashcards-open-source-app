import { reviewEventCohorts, reviewEventPlatforms, runAdminQuery } from "../../adminApi";
import type { AdminAppConfig } from "../../config";
import type { AnalyticsFilterState } from "../../filters/analyticsFilters";
import {
  buildAppUiLanguagesActorIdsSqlLines,
  buildAppVersionsFilterSql,
  buildConnectionCountriesActorIdsSqlLines,
  buildEventPlatformsFilterSql,
  buildExcludedActorSqlLines,
  buildInPredicateSql,
  buildTrustedActorRowsFilterSql,
  buildUserCohortsFilterSql,
  isEveryUserCohortSelected,
} from "../../filters/filterSql";
import { escapeSqlStringLiteral } from "../../sql";
import { assertValidDateRange } from "../reportValues";
import { isUserPathEventId, maxUserPathEvents, userPathPresets, type UserPathEventId } from "./events";
import { parseUserPathsReport, type UserPathsReport } from "./result";
export type { UserPathCounts, UserPathNode, UserPathEdge, UserPathNextStep, UserPathsReport } from "./result";

export const userPathSessions = ["all", "first", "later"] as const;
export const userPathSignInStates = ["all", "guest", "signed-in"] as const;

export type UserPathsOptions = Readonly<{
  eventIds: ReadonlyArray<UserPathEventId>;
  sessions: (typeof userPathSessions)[number];
  signInState: (typeof userPathSignInStates)[number];
  collapseRepeats: boolean;
}>;

export const defaultUserPathsOptions: UserPathsOptions = {
  eventIds: userPathPresets[0].eventIds,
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
    || typeof options.collapseRepeats !== "boolean") {
    throw new Error("User paths requires valid session, sign-in and repeat settings.");
  }
  const { eventIds } = options;
  if (!Array.isArray(eventIds) || eventIds.length < 1 || eventIds.length > maxUserPathEvents
    || new Set(eventIds).size !== eventIds.length || !eventIds.every(isUserPathEventId)) {
    throw new Error(`User paths requires 1–${maxUserPathEvents} distinct events from the catalog.`);
  }
}

// Only narrowed filters need history. A selected date, platform or step must never promote a later
// launch to first. Tied first launches in different sessions cannot identify a unique first session.
function buildHistoryJoinSql(filters: AnalyticsFilterState, options: UserPathsOptions, rangeStart: string): string {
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
  return `JOIN (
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
  ) AS eligible USING (actor_id, platform, session_id)`;
}

export function buildUserPathsSql(filters: AnalyticsFilterState, options: UserPathsOptions): string {
  validateInputs(filters, options);
  const { dateRange, connectionCountries, appUiLanguages } = filters;
  const rangeStart = `(${escapeSqlStringLiteral(dateRange.from)}::date::timestamp AT TIME ZONE 'UTC')`;
  const rangeEnd = `((${escapeSqlStringLiteral(dateRange.to)}::date + 1)::timestamp AT TIME ZONE 'UTC')`;
  // Membership uses sets: the language source in particular repeats a person once per matching event.
  const country = connectionCountries.length === 0 ? "" :
    `AND event.actor_id::text IN (\n${buildConnectionCountriesActorIdsSqlLines(connectionCountries, dateRange).join("\n")}\n  )`;
  const language = appUiLanguages.length === 0 ? "" :
    `AND event.actor_id::text IN (\n${buildAppUiLanguagesActorIdsSqlLines(appUiLanguages, dateRange).join("\n")}\n  )`;

  return `WITH app_events AS NOT MATERIALIZED (
  SELECT actor_id, platform, session_id, occurred_at, trust_level, app_version, event_name,
    CASE WHEN event_name = 'screen_viewed' THEN 'screen:' || screen ELSE event_name END AS step
  FROM analytics.product_events_resolved
  WHERE origin = 'client' AND actor_id IS NOT NULL AND session_id IS NOT NULL
    AND platform IN ('ios', 'android', 'web') AND (platform <> 'web' OR app_version IS NOT NULL)
    AND ${buildTrustedActorRowsFilterSql("trust_level")}
    AND occurred_at < ${rangeEnd}
), selected AS (
  SELECT actor_id, platform, session_id, occurred_at, step
  FROM app_events AS event
  ${buildHistoryJoinSql(filters, options, rangeStart)}
  WHERE occurred_at >= ${rangeStart}
    AND ${buildEventPlatformsFilterSql("event.platform", filters.eventPlatforms)}
    AND ${buildInPredicateSql("step", options.eventIds)}
    ${country}
    ${language}
${buildExcludedActorSqlLines("event.actor_id::text").join("\n")}
), instants AS (
  SELECT selected.*, MIN(step) OVER instant <> MAX(step) OVER instant AS tied
  FROM selected
  WINDOW instant AS (PARTITION BY actor_id, platform, session_id, occurred_at)
), checked AS (
  SELECT instants.*, BOOL_OR(tied) OVER (PARTITION BY actor_id, platform, session_id) AS ambiguous,
    LAG(step) OVER (PARTITION BY actor_id, platform, session_id ORDER BY occurred_at) AS previous_step
  FROM instants
), paths AS (
  SELECT actor_id, platform, session_id, step,
    LEAD(step) OVER path AS destination, LEAD(step, 2) OVER path AS next_step,
    EXTRACT(EPOCH FROM (LEAD(occurred_at) OVER path - occurred_at)) AS seconds
  FROM checked
  WHERE NOT ambiguous${options.collapseRepeats ? " AND step IS DISTINCT FROM previous_step" : ""}
  WINDOW path AS (PARTITION BY actor_id, platform, session_id ORDER BY occurred_at)
)
SELECT CASE WHEN GROUPING(step) = 1 THEN 'total'
    WHEN GROUPING(destination) = 1 THEN 'node'
    WHEN GROUPING(next_step) = 1 THEN 'edge' ELSE 'next' END AS kind,
  step, destination, next_step,
  COUNT(DISTINCT actor_id) AS people,
  COUNT(DISTINCT (actor_id, platform, session_id)) AS sessions,
  COUNT(*) AS occurrences,
  COUNT(DISTINCT actor_id) FILTER (WHERE destination IS NULL) AS last_people,
  COUNT(*) FILTER (WHERE destination IS NULL) AS last_sessions,
  percentile_cont(0.5) WITHIN GROUP (ORDER BY seconds) AS median_seconds,
  CASE WHEN GROUPING(step) = 1 THEN (
    SELECT COUNT(DISTINCT (actor_id, platform, session_id)) FROM checked WHERE ambiguous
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
  return parseUserPathsReport(response, options.eventIds);
}
