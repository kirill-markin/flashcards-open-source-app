import {
  automatedActorIdsSqlLines,
  automationInstallationActorIdsSqlLines,
  buildExcludedActorSqlLines,
  buildStudyAnsweredEventsFilterSql,
  excludedAdminActorIdsSqlLines,
  excludedListedActorIdsSqlLines,
  excludedTestEmailActorIdsSqlLines,
  probableAndroidBurstActorIdsSqlLines,
  probableScraperFleetActorIdsSqlLines,
  sandboxBillingActorIdsSqlLines,
  testDistributionInstallationActorIdsSqlLines,
} from "../../../backend/src/reviewMetricsSql";
export { buildExcludedActorSqlLines } from "../../../backend/src/reviewMetricsSql";
import {
  reviewEventCohorts,
  reviewEventPlatforms,
  type ReviewEventCohort,
  type ReviewEventPlatform,
} from "../adminApi";
import { escapeSqlStringLiteral } from "../sql";
import {
  buildEventPlatformsFilterSql,
  buildInPredicateSql,
  buildSubqueryMembershipSql,
  buildTrustedActorRowsFilterSql,
  isEventPlatformsNarrowed,
} from "../../../backend/src/levelOneReports/filterSql";
export * from "../../../backend/src/levelOneReports/filterSql";
import {
  isAcceptedMinimumCount,
  type AnalyticsDateRange,
  type AnalyticsFilterState,
  type AnalyticsMinimumEventCount,
  type AppStoreProductPageFilterState,
} from "./analyticsFilters";

// The SQL half of `AnalyticsFilterState`: one predicate builder per filter field, so every report
// applies a selection the same way and the "what does an empty selection mean" decisions live here
// once.
//
// Each builder takes the SQL expression to compare rather than a column name, because every report
// derives its own actor, cohort and platform expressions - a cohort in particular is a comparison
// between a row's date and that actor's first day of the activity the report counts, and no two
// reports count the same activity.

/**
 * Why `buildExcludedActorSqlLines` drops an actor: the names of its matching arms, comma-separated,
 * or `''` for an actor every report keeps, a NULL actor included.
 */
export function buildExcludedActorReasonSql(actorIdSqlExpression: string): string {
  const inline = (lines: ReadonlyArray<string>): string => lines.map((line) => line.trim()).join(" ");
  return [
    "concat_ws(', ',",
    `  CASE WHEN ${actorIdSqlExpression} IN (${inline(excludedTestEmailActorIdsSqlLines)}) THEN 'test email' END,`,
    `  CASE WHEN ${actorIdSqlExpression} IN (${inline(excludedAdminActorIdsSqlLines)}) THEN 'admin' END,`,
    `  CASE WHEN ${actorIdSqlExpression} IN (${inline(excludedListedActorIdsSqlLines)}) THEN 'exclusion list' END,`,
    `  CASE WHEN ${actorIdSqlExpression} IN (${inline(automatedActorIdsSqlLines)}) THEN 'automated client' END,`,
    `  CASE WHEN ${actorIdSqlExpression} IN (${inline(automationInstallationActorIdsSqlLines)}) THEN 'automation guest install' END,`,
    `  CASE WHEN ${actorIdSqlExpression} IN (${inline(testDistributionInstallationActorIdsSqlLines)}) THEN 'test distribution install' END,`,
    `  CASE WHEN ${actorIdSqlExpression} IN (${inline(sandboxBillingActorIdsSqlLines)}) THEN 'sandbox billing' END,`,
    `  CASE WHEN ${actorIdSqlExpression} IN (${inline(probableAndroidBurstActorIdsSqlLines)}) THEN 'probable Android test burst' END,`,
    `  CASE WHEN ${actorIdSqlExpression} IN (${inline(probableScraperFleetActorIdsSqlLines)}) THEN 'scraper fleet' END`,
    ")",
  ].join("\n");
}

/** Picking nobody keeps every user, so an empty selection is the absence of a filter rather than "none". */
export function buildUsersFilterSql(
  actorIdSqlExpression: string,
  users: ReadonlyArray<string>,
): string {
  return users.length === 0 ? "TRUE" : buildInPredicateSql(actorIdSqlExpression, users);
}

/** Both sides are selected by default, so an empty selection is a deliberate "neither" and matches nothing. */
export function buildUserCohortsFilterSql(
  cohortSqlExpression: string,
  userCohorts: ReadonlyArray<ReviewEventCohort>,
): string {
  return buildInPredicateSql(cohortSqlExpression, userCohorts);
}

// `catalog_deck_installed` is the one counted event type with a visible counterpart on screen, the
// `Catalog deck installs` section, and a threshold that counted more installs than that section shows
// would let the threshold the filter bar names and that chart disagree about the same person. So this
// repeats the one exclusion of the `deck_installs` CTE of `buildCatalogInstallsSql` that a threshold
// can still decide: the delisted `test` fixture of
// `db/migrations/0111_delist_catalog_test_fixture.sql`. The shared actor exclusions of
// `buildExcludedActorSqlLines` are deliberately not repeated, because every set of users a threshold
// is applied to has already dropped those actors itself.
const catalogInstallThresholdExclusionSqlLines = [
  "    AND threshold_events.event_properties ->> 'package_slug' <> 'test'",
];

// One threshold, as the set of actors that cleared it. The count is taken inside the selected range
// on `analytics.product_events_resolved`, the one table every report here reads, so a threshold means
// the same thing on every area no matter which activity that area charts. Actors are compared as text
// because that is how each report already exposes its own actor id; `actor_id IS NOT NULL` keeps the
// set free of a NULL, which would otherwise make a non-match read as unknown rather than as false.
//
// The trust rule is restated for the same reason the range is: a threshold decides whether a person
// is kept, so counting rows the report itself refuses to count would let `app_opened:N` keep or drop
// someone on evidence no chart of that report shows.
function buildMinimumEventCountFilterSql(
  actorIdSqlExpression: string,
  minimumEventCount: AnalyticsMinimumEventCount,
  dateRange: AnalyticsDateRange,
): string {
  if (isAcceptedMinimumCount(minimumEventCount.minimumCount) === false) {
    throw new Error(
      `Minimum event count for ${minimumEventCount.eventType} must be a whole number of at least 1. Got ${minimumEventCount.minimumCount}.`,
    );
  }

  const appleAds = minimumEventCount.eventType === "apple_ads_attribution";
  const countSql = appleAds ? "COUNT(DISTINCT threshold_events.anonymous_id)" : "COUNT(*)";
  const eventFilterSql = minimumEventCount.eventType === "review_answered"
    ? buildStudyAnsweredEventsFilterSql("threshold_events")
    : `threshold_events.event_name = ${escapeSqlStringLiteral(minimumEventCount.eventType)}`;

  return buildSubqueryMembershipSql(actorIdSqlExpression, [
    "  SELECT threshold_events.actor_id::text",
    "  FROM analytics.product_events_resolved AS threshold_events",
    `  WHERE ${eventFilterSql}`,
    "    AND threshold_events.actor_id IS NOT NULL",
    `    AND ${buildTrustedActorRowsFilterSql("threshold_events.trust_level")}`,
    "    AND threshold_events.occurred_at >= (",
    `      (${escapeSqlStringLiteral(dateRange.from)}::date)::timestamp AT TIME ZONE 'UTC'`,
    "    )",
    "    AND threshold_events.occurred_at < (",
    `      (${escapeSqlStringLiteral(dateRange.to)}::date + INTERVAL '1 day')::timestamp AT TIME ZONE 'UTC'`,
    "    )",
    ...(appleAds
      ? ["    AND threshold_events.event_properties ->> 'result' = 'matched'"]
      : []),
    ...(minimumEventCount.eventType === "catalog_deck_installed"
      ? catalogInstallThresholdExclusionSqlLines
      : []),
    "  GROUP BY threshold_events.actor_id",
    `  HAVING ${countSql} >= ${minimumEventCount.minimumCount}`,
  ]);
}

/**
 * Every selected threshold at once: a user has to clear all of them, so they compose with AND, and
 * selecting none is the absence of a filter rather than "nobody".
 *
 * This restricts people rather than rows, so a report applies it wherever its own set of counted
 * users is decided - which on a report with a distinct-user denominator is the CTE that cohort is
 * built from, not only the rows counted inside it.
 */
export function buildMinimumEventCountsFilterSql(
  actorIdSqlExpression: string,
  minimumEventCounts: ReadonlyArray<AnalyticsMinimumEventCount>,
  dateRange: AnalyticsDateRange,
): string {
  if (minimumEventCounts.length === 0) {
    return "TRUE";
  }

  // Parenthesized as a whole, so a caller can drop it into an `OR` branch as safely as into an
  // `AND` chain.
  return `(${minimumEventCounts
    .map((minimumEventCount) => buildMinimumEventCountFilterSql(
      actorIdSqlExpression,
      minimumEventCount,
      dateRange,
    ))
    .join("\n  AND ")})`;
}

/**
 * A row whose cohort cannot be decided is kept only while both cohorts are selected, which is the
 * state the filter row treats as "no cohort filter". Catalog installs are the one report with that
 * case: an installer with no trusted `app_opened` day inside the range belongs to neither side,
 * trusted as `buildTrustedActorRowsFilterSql` defines it.
 */
export function isEveryUserCohortSelected(filters: AnalyticsFilterState): boolean {
  return filters.userCohorts.length === reviewEventCohorts.length;
}

/**
 * True once the cohort or the platform selection stops spanning every value. Community rows carry no
 * cohort and no platform of their own, so this is what makes them fall back to the users that still
 * have review events in range.
 */
export function isCohortOrPlatformNarrowed(filters: AnalyticsFilterState): boolean {
  return isEveryUserCohortSelected(filters) === false
    || isEventPlatformsNarrowed(filters.eventPlatforms);
}

/**
 * The column each App Store field compares, the same in `apple_discovery_engagement` and
 * `apple_downloads`.
 */
export const appStoreProductPageFilterColumnSqlNames: Readonly<
  Record<keyof AppStoreProductPageFilterState, string>
> = {
  appStoreTerritories: "territory",
  appStoreDevices: "device",
  appStoreSourceTypes: "source_type",
};

/**
 * One `AND` line per narrowed App Store field on an Apple row, `[]` when none is narrowed. Picking
 * nothing keeps every value, and a picked value matches Apple's stored value exactly.
 */
export function buildAppStoreProductPageFilterSqlLines(
  rowAlias: string,
  filters: AppStoreProductPageFilterState,
): ReadonlyArray<string> {
  return (Object.keys(appStoreProductPageFilterColumnSqlNames) as ReadonlyArray<keyof AppStoreProductPageFilterState>)
    .filter((field) => filters[field].length > 0)
    .map((field) => buildInPredicateSql(
      `${rowAlias}.${appStoreProductPageFilterColumnSqlNames[field]}`,
      filters[field],
    ));
}
