import { productEventDeviceTypes, reviewEventPlatforms, type AnalyticsDateRange, type ProductEventDeviceType, type ReviewEventPlatform } from "./reportFilters";
import { escapeSqlStringLiteral } from "./sql";

// The credential-free collector accepts caller-supplied visitor IDs and client-reportable events
// such as app_opened. These rows can describe marketing-site traffic but cannot establish a person
// in an app activity report or advance that person's funnel.
export function buildTrustedActorRowsFilterSql(trustLevelSqlExpression: string): string {
  return `${trustLevelSqlExpression} <> 'anonymous_client'`;
}

// Use for cookieless visitors whose hashes never resolve to an actor. A null verdict means the
// collector did not assess the row.
export function buildNonAutomatedClientRowsFilterSql(automatedClientSqlExpression: string): string {
  return `${automatedClientSqlExpression} IS NOT TRUE`;
}

// The half-open UTC instants of a range, as the expressions a timestamp column is compared to. Each
// one is parenthesized whole, so it drops into a comparison as safely as into a select list.
function buildRangeStartSql(dateRange: AnalyticsDateRange): string {
  return `((${escapeSqlStringLiteral(dateRange.from)}::date)::timestamp AT TIME ZONE 'UTC')`;
}

function buildRangeEndSql(dateRange: AnalyticsDateRange): string {
  return `((${escapeSqlStringLiteral(dateRange.to)}::date + INTERVAL '1 day')::timestamp AT TIME ZONE 'UTC')`;
}

export function buildInPredicateSql(sqlExpression: string, values: ReadonlyArray<string>): string {
  if (values.length === 0) {
    return "FALSE";
  }

  return `${sqlExpression} IN (${values.map(escapeSqlStringLiteral).join(", ")})`;
}

/**
 * One person-level membership test, as `= ANY (ARRAY(...))` over an uncorrelated subquery.
 *
 * DELIBERATELY NOT `IN (SELECT ...)`, and the difference is only a planning one: both forms mean the
 * same set here, because every subquery below selects an actor id it has already guarded as non-NULL,
 * which is the one case the two disagree on. Every caller compares an actor expression a report reads
 * off a CTE, and a CTE scan carries no column statistics, so the planner falls back to a `rows=1`
 * guess for the outer side, picks a nested loop and re-executes the whole inner subquery once per
 * outer row - which on a range-wide scan of `analytics.product_events_resolved` is what takes a report
 * past the 30s `reporting_readonly` statement timeout. `ARRAY(...)` around the subquery makes it an
 * InitPlan: it is uncorrelated, so it is evaluated exactly once no matter how wrong that outer
 * estimate is, and the outer row then probes the finished array.
 */
export function buildSubqueryMembershipSql(
  sqlExpression: string,
  subquerySqlLines: ReadonlyArray<string>,
): string {
  return [
    `${sqlExpression} = ANY (ARRAY(`,
    ...subquerySqlLines,
    "))",
  ].join("\n");
}

/** Every platform is selected by default, so an empty selection matches nothing, as on the cohorts. */
export function buildEventPlatformsFilterSql(
  platformSqlExpression: string,
  eventPlatforms: ReadonlyArray<ReviewEventPlatform>,
): string {
  return buildInPredicateSql(platformSqlExpression, eventPlatforms);
}

/** False when every platform is selected, which the closed platform domain makes the same as no filter. */
export function isEventPlatformsNarrowed(eventPlatforms: ReadonlyArray<ReviewEventPlatform>): boolean {
  return eventPlatforms.length !== reviewEventPlatforms.length;
}

/**
 * `AND` and the platform predicate, or `""` when every platform is selected, for a report whose
 * default statement must stay the one it ran before the platform filter existed.
 */
export function buildEventPlatformsNarrowingSql(
  platformSqlExpression: string,
  eventPlatforms: ReadonlyArray<ReviewEventPlatform>,
): string {
  return isEventPlatformsNarrowed(eventPlatforms)
    ? `AND ${buildEventPlatformsFilterSql(platformSqlExpression, eventPlatforms)}`
    : "";
}

/**
 * `AND` and the device class predicate on the raw `device_type` column, or `""` when every class is
 * selected, as `buildEventPlatformsNarrowingSql`: an empty selection matches nothing. `unknown` becomes
 * `IS NULL` rather than a `COALESCE`, which the planner cannot estimate: stacked on the platform
 * predicate it estimated one `app_opened` row and turned every join above into a nested loop.
 */
export function buildEventDeviceTypesNarrowingSql(
  deviceTypeColumnSql: string,
  eventDeviceTypes: ReadonlyArray<ProductEventDeviceType>,
): string {
  if (eventDeviceTypes.length === productEventDeviceTypes.length) {
    return "";
  }

  const knownDeviceTypes = eventDeviceTypes.filter((deviceType) => deviceType !== "unknown");
  if (!eventDeviceTypes.includes("unknown")) {
    return `AND ${buildInPredicateSql(deviceTypeColumnSql, knownDeviceTypes)}`;
  }

  return knownDeviceTypes.length === 0
    ? `AND ${deviceTypeColumnSql} IS NULL`
    : `AND (${buildInPredicateSql(deviceTypeColumnSql, knownDeviceTypes)} OR ${deviceTypeColumnSql} IS NULL)`;
}

/** Picking no app version keeps every version, an unknown one included, so an empty selection is no filter. */
export function buildAppVersionsFilterSql(
  appVersionSqlExpression: string,
  appVersions: ReadonlyArray<string>,
): string {
  return appVersions.length === 0 ? "TRUE" : buildInPredicateSql(appVersionSqlExpression, appVersions);
}

/** `AND` and the app version predicate, or `""` when no version is picked, as `buildEventPlatformsNarrowingSql`. */
export function buildAppVersionsNarrowingSql(
  appVersionSqlExpression: string,
  appVersions: ReadonlyArray<string>,
): string {
  return appVersions.length === 0 ? "" : `AND ${buildInPredicateSql(appVersionSqlExpression, appVersions)}`;
}

const resolvedCountrySampleEventsSourceSql = "analytics.product_events_resolved AS sample_events";

/**
 * The retained connection samples of one range, as one row per (actor, sampled country, event UI
 * locale). Audience dimensions, country options and filters, and per-actor placement all use the
 * same event predicates and endpoint matching.
 *
 * `eventPlatforms` narrows the samples to a platform selection, and `null` is every platform. The
 * filter and the option list both pass `null`, because a person's connection country is not a
 * property of the platform slice on screen, and because
 * `analytics.installation_country_observations.platform` only ever holds `web`, `ios` or `android`
 * (`db/migrations/0137_audience_context.sql`): narrowing the platform field to `unattributed` alone -
 * the natural way to read the catalog installs section, whose rows are always `unattributed` - would
 * otherwise make the country predicate match nobody and empty every section. The audience report
 * passes its own selection, because its charts count the platform slice on screen.
 *
 * ENDPOINT EQUALITY PROVES THE ACCEPTED SAMPLING BATCH, not the queued event's location. A sample is
 * matched to the client events of the same installation and platform whose `server_received_at` is
 * exactly one endpoint of the observation period. There is deliberately no interval overlap and no
 * `analytics.installation_profiles.user_id` ownership join.
 *
 * DETAILED COUNTRY HISTORY IS KEPT FOR 90 DAYS ONLY
 * (`db/migrations/0137_audience_context.sql`), so the observation period and the matched endpoint
 * both have to fall inside that window as well as inside the range. What comes out is a conservative
 * lower bound: an actor with no retained sample carries no country at all, and a long range loses
 * proportionally more of them.
 */
export function buildConnectionCountrySamplesSql(
  dateRange: AnalyticsDateRange,
  eventPlatforms: ReadonlyArray<ReviewEventPlatform> | null,
): string {
  return [
    buildConnectionCountrySampleJoinSql(dateRange, resolvedCountrySampleEventsSourceSql),
    buildConnectionCountrySampleEventFiltersSql(dateRange, eventPlatforms),
  ].join("\n");
}

function buildConnectionCountrySampleJoinSql(
  dateRange: AnalyticsDateRange,
  sampleEventsSourceSql: string,
): string {
  const rangeStartSql = buildRangeStartSql(dateRange);
  const rangeEndSql = buildRangeEndSql(dateRange);
  const retainedSinceSql = "now() - INTERVAL '90 days'";

  return [
    "SELECT DISTINCT sample_events.actor_id, sample_endpoints.country, sample_events.ui_locale",
    "FROM (",
    "  SELECT DISTINCT",
    "    observation.anonymous_id,",
    "    observation.platform,",
    "    observation.country,",
    "    endpoint.sample_time",
    "  FROM analytics.installation_country_observations AS observation",
    "  CROSS JOIN LATERAL (VALUES (observation.first_seen), (observation.sampled_at))",
    "    AS endpoint(sample_time)",
    `  WHERE observation.last_seen >= ${retainedSinceSql}`,
    `    AND endpoint.sample_time >= ${retainedSinceSql}`,
    `    AND endpoint.sample_time >= ${rangeStartSql}`,
    `    AND endpoint.sample_time < ${rangeEndSql}`,
    ") AS sample_endpoints",
    `JOIN ${sampleEventsSourceSql}`,
    "  ON sample_events.anonymous_id = sample_endpoints.anonymous_id",
    "  AND sample_events.platform = sample_endpoints.platform",
    "  AND sample_events.server_received_at = sample_endpoints.sample_time",
  ].join("\n");
}

function buildConnectionCountrySampleEventFiltersSql(
  dateRange: AnalyticsDateRange,
  eventPlatforms: ReadonlyArray<ReviewEventPlatform> | null,
): string {
  return [
    "WHERE sample_events.origin = 'client'",
    // A sample nobody can be resolved behind names no person to keep or to offer.
    "  AND sample_events.actor_id IS NOT NULL",
    // `origin = 'client'` above is exactly what a credential-free collector row carries, and every
    // reader of this fragment puts a person in a country. See `buildTrustedActorRowsFilterSql`.
    `  AND ${buildTrustedActorRowsFilterSql("sample_events.trust_level")}`,
    `  AND sample_events.occurred_at >= ${buildRangeStartSql(dateRange)}`,
    `  AND sample_events.occurred_at < ${buildRangeEndSql(dateRange)}`,
    ...(eventPlatforms === null ? [] : [
      `  AND ${buildEventPlatformsFilterSql("COALESCE(sample_events.platform, 'unattributed')", eventPlatforms)}`,
    ]),
  ].join("\n");
}

/**
 * Picking no country keeps every user, as on the users field.
 *
 * This restricts people rather than rows: a user matches a country when at least one retained sample
 * says so, so a user with no retained sample matches no country at all and is dropped as soon as this
 * field is narrowed. The samples are read across every platform whatever the platform field says, so
 * the platform dimension never narrows what this can match, which is exactly how its own range-scoped
 * option list reads them too. The list is still a strict subset of what this matches, because it
 * restates the shared actor exclusions on purpose. The audience report's own
 * country and pair charts stay narrowed to the selected platforms, so a person kept by this filter can
 * still land in their `unknown` buckets.
 */
export function buildConnectionCountriesFilterSql(
  actorIdSqlExpression: string,
  connectionCountries: ReadonlyArray<string>,
  dateRange: AnalyticsDateRange,
): string {
  if (connectionCountries.length === 0) {
    return "TRUE";
  }

  return buildSubqueryMembershipSql(actorIdSqlExpression, buildConnectionCountriesActorIdsSqlLines(connectionCountries, dateRange));
}

/** The `actor_id::text` rows, repeated per sample, that a non-empty country selection keeps. */
export function buildConnectionCountriesActorIdsSqlLines(
  connectionCountries: ReadonlyArray<string>,
  dateRange: AnalyticsDateRange,
): ReadonlyArray<string> {
  return [
    "  SELECT country_samples.actor_id::text",
    "  FROM (",
    buildConnectionCountrySamplesSql(dateRange, null),
    "  ) AS country_samples",
    `  WHERE ${buildInPredicateSql("country_samples.country", connectionCountries)}`,
  ];
}

/**
 * One connection country per actor over the range, as `actor_id, country`, for a report that has to
 * place a person somewhere rather than test a selection: the funnel `Group by` field and the Who opened
 * the app country breakdown read it.
 *
 * `MIN` IS THE RULE, NOT AN APPROXIMATION OF ONE. A person whose retained samples name two countries
 * in the range is placed in the alphabetically first of them, deliberately, so the group key is a
 * function of the person and the range alone: it does not depend on which sample is read first, and
 * it needs neither a most-recent nor an entry-time rule, both of which would cost another scan to
 * decide something the dimension does not claim. The samples are the same fragment the country
 * filter and the country option list read, across every platform, so a country means the same
 * evidence here as everywhere else; a person with no retained sample yields no row at all, and the
 * funnel's own `COALESCE` is what turns that into the `Unresolved` group.
 *
 * THE KEY IS NOT NARROWED BY `buildConnectionCountriesFilterSql`. That filter keeps a person when
 * ANY of their samples matches the selection, while this places them at the alphabetically first of
 * all of them, so a person kept by a `DE` selection can be grouped under an `AT` they were also seen
 * in. A report that shows both says so where it shows them.
 *
 * `actorIdsSql`, an uncorrelated `SELECT` of `uuid` actor ids, restricts the output to those people,
 * or `null` places everybody.
 */
export function buildActorConnectionCountrySql(dateRange: AnalyticsDateRange, actorIdsSql: string | null): string {
  return buildActorConnectionCountryFromSamplesSql(buildConnectionCountrySamplesSql(dateRange, null), actorIdsSql);
}

export function buildActorConnectionCountryFromMaterializedEventsSql(dateRange: AnalyticsDateRange): string {
  // Keep the First Launch country breakdown from repeatedly scanning resolved events for sample endpoints.
  const samplesSql = [
    "WITH sample_events AS MATERIALIZED (",
    "SELECT sample_events.actor_id, sample_events.anonymous_id, sample_events.platform,",
    "       sample_events.server_received_at, sample_events.ui_locale",
    `FROM ${resolvedCountrySampleEventsSourceSql}`,
    buildConnectionCountrySampleEventFiltersSql(dateRange, null),
    ")",
    buildConnectionCountrySampleJoinSql(dateRange, "sample_events"),
  ].join("\n");
  return buildActorConnectionCountryFromSamplesSql(samplesSql, null);
}

function buildActorConnectionCountryFromSamplesSql(samplesSql: string, actorIdsSql: string | null): string {
  return [
    "SELECT country_samples.actor_id, MIN(country_samples.country) AS country",
    "FROM (",
    samplesSql,
    ") AS country_samples",
    ...(actorIdsSql === null ? [] : [`WHERE ${buildSubqueryMembershipSql("country_samples.actor_id", [actorIdsSql])}`]),
    "GROUP BY country_samples.actor_id",
  ].join("\n");
}

/**
 * One app interface language per actor over the range, as `actor_id, ui_locale`, over exactly the
 * trusted rows the language filter reads.
 *
 * `MIN` means the same thing it means for the country above, including that it is not narrowed by
 * `buildAppUiLanguagesFilterSql`: a person whose events in range carry two locales is placed in the
 * alphabetically first one, so the group key is a function of the person and the range alone. An old
 * client and an old queued event carry no locale, and there is no `ui_locale IS NOT NULL` predicate
 * here on purpose: such a person yields a row whose `ui_locale` is NULL rather than no row at all,
 * which the funnel's `COALESCE` groups as `Unresolved` exactly as it does a missing row.
 * `actorIdsSql` restricts the people as it does for the country above.
 */
export function buildActorAppUiLanguageSql(dateRange: AnalyticsDateRange, actorIdsSql: string | null): string {
  return [
    "SELECT ui_locale_events.actor_id, MIN(ui_locale_events.ui_locale) AS ui_locale",
    "FROM analytics.product_events_resolved AS ui_locale_events",
    "WHERE ui_locale_events.actor_id IS NOT NULL",
    `  AND ${buildTrustedActorRowsFilterSql("ui_locale_events.trust_level")}`,
    `  AND ui_locale_events.occurred_at >= ${buildRangeStartSql(dateRange)}`,
    `  AND ui_locale_events.occurred_at < ${buildRangeEndSql(dateRange)}`,
    ...(actorIdsSql === null ? [] : [`  AND ${buildSubqueryMembershipSql("ui_locale_events.actor_id", [actorIdsSql])}`]),
    "GROUP BY ui_locale_events.actor_id",
  ].join("\n");
}

/**
 * Picking no language keeps every user.
 *
 * `ui_locale` is the interface language the client recorded on the event before queuing it, taken
 * inside the range over every event rather than over one report's own event name, and across every
 * platform whatever the platform field says, so the platform dimension never narrows what this can
 * match, which is exactly how its own range-scoped option list reads them too. The list is still a
 * strict subset of what this matches, because it restates the shared actor exclusions on purpose.
 * The audience report's own language and pair charts stay narrowed to the selected platforms, so a
 * person kept by this filter can still land in their `unknown` buckets. An old client and an old
 * queued event carry no locale, so a user whose events in range carry none matches no language and is
 * dropped as soon as this field is narrowed. This restricts people rather than rows, so one person's
 * other events stay counted.
 */
export function buildAppUiLanguagesFilterSql(
  actorIdSqlExpression: string,
  appUiLanguages: ReadonlyArray<string>,
  dateRange: AnalyticsDateRange,
): string {
  if (appUiLanguages.length === 0) {
    return "TRUE";
  }

  return buildSubqueryMembershipSql(actorIdSqlExpression, buildAppUiLanguagesActorIdsSqlLines(appUiLanguages, dateRange));
}

/** The `actor_id::text` rows, repeated per event, that a non-empty language selection keeps. */
export function buildAppUiLanguagesActorIdsSqlLines(
  appUiLanguages: ReadonlyArray<string>,
  dateRange: AnalyticsDateRange,
): ReadonlyArray<string> {
  return [
    "  SELECT ui_locale_events.actor_id::text",
    "  FROM analytics.product_events_resolved AS ui_locale_events",
    `  WHERE ${buildInPredicateSql("ui_locale_events.ui_locale", appUiLanguages)}`,
    "    AND ui_locale_events.actor_id IS NOT NULL",
    // This keeps a person, and it reads every event name, so it reads the names the credential-free
    // collector accepts too. See `buildTrustedActorRowsFilterSql`.
    `    AND ${buildTrustedActorRowsFilterSql("ui_locale_events.trust_level")}`,
    `    AND ui_locale_events.occurred_at >= ${buildRangeStartSql(dateRange)}`,
    `    AND ui_locale_events.occurred_at < ${buildRangeEndSql(dateRange)}`,
  ];
}
