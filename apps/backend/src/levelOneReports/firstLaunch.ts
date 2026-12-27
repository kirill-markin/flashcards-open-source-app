import type { AdminQueryRow } from "../admin/queryContract";
import type { ReportQueryResponse } from "./reportQuery";
import { reviewEventPlatforms, type AnalyticsDateRange, type ReviewEventPlatform } from "./reportFilters";
import {
  buildActorAppUiLanguageSql,
  buildActorConnectionCountryFromMaterializedEventsSql,
  buildAppUiLanguagesFilterSql,
  buildConnectionCountriesFilterSql,
  buildEventPlatformsFilterSql,
  buildTrustedActorRowsFilterSql,
} from "./filterSql";
import {
  buildExcludedActorSqlLines,
  buildReviewAnsweredEventFilterSql,
  buildStudyAnsweredEventsFilterSql,
} from "../reviewMetricsSql";
import { buildEventDeviceSql } from "./eventDeviceSql";
import { escapeSqlStringLiteral } from "./sql";
import { firstLaunchFunnelStepIds, isFirstLaunchFunnelStepId, type FirstLaunchFunnelStepId } from "./firstLaunchProgress";
import { funnelConversionWindowDays } from "./funnelConversionWindow";
import {
  buildReportBucketColumnsSql,
  buildReportBucketSql,
  buildReportBucketsCteSql,
  parseReportBucket,
  type ReportBucket,
} from "./reportPeriod";
import { assertIsString, assertValidDateRange, laterCalendarDate, toInteger } from "./reportValues";

export const firstLaunchFunnelReportLabel = "First launch funnel";

/**
 * The first UTC day first launches count from, whatever range is selected: the first day on which the
 * iOS, Android and web apps all reported the review-screen `screen_viewed` and `review_card_revealed`.
 * Before it a first launch would fall out at step two although the person may have studied.
 */
export const firstLaunchFunnelStartDate = "2026-09-01";

/** Where "studied it properly" is drawn, the same line the deck funnel draws. */
export const firstLaunchEngagedReviewThreshold = 20;

/** People per step, each step a subset of the one before it: one group's, or the funnel's own sum. */
export type FirstLaunchFunnelCounts = Readonly<{
  firstLaunchCount: number;
  reviewScreenCount: number;
  revealedCount: number;
  oneReviewCount: number;
  reviewAndCardAddedCount: number;
  twoReviewsCount: number;
  twoReviewDaysCount: number;
  engagedReturningCount: number;
  /** First launches whose seven-day window had not closed when the query ran. */
  maturingCount: number;
}>;

/**
 * One group's counts under the key the SQL produced: the dimension's own value,
 * `unresolvedFunnelGroupKey` for a person it cannot place, or `ungroupedFirstLaunchGroupKey`
 * while no dimension is selected.
 */
export type FirstLaunchFunnelGroup = FirstLaunchFunnelCounts & Readonly<{ key: string }>;

/**
 * A range nobody entered returns no groups. Otherwise there is one group without a dimension.
 */
export type FirstLaunchFunnelReport = Readonly<{
  generatedAtUtc: string;
  groups: ReadonlyArray<FirstLaunchFunnelGroup>;
}>;

export type FirstLaunchCohortReport = Readonly<{
  generatedAtUtc: string;
  weeks: ReadonlyArray<FirstLaunchFunnelCounts & Readonly<{
    bucket: ReportBucket;
    coveredRange: AnalyticsDateRange | null;
  }>>;
}>;

export const ungroupedFirstLaunchGroupKey = "all";

export type FirstLaunchFilters = Readonly<{
  dateRange: AnalyticsDateRange;
  eventPlatforms: ReadonlyArray<ReviewEventPlatform>;
  connectionCountries: ReadonlyArray<string>;
  appUiLanguages: ReadonlyArray<string>;
}>;

/**
 * How long before the first app launch a `card_created` may be and still not count as earlier activity.
 *
 * Every client seeds the demo onboarding card (`docs/demo-card.md`) during the first launch, and its
 * server-derived `card_created` can land just before the launch event. On iOS the store seeds it
 * before `Analytics.track(.appOpened(launchType: .cold))` runs, and on Android the startup coroutine
 * races the lifecycle `ON_START` that tracks the open. The card also carries the device's raw clock,
 * while client events are corrected for clock skew.
 */
export const firstLaunchDemoCardAllowanceSeconds = 60;

/**
 * A row that is an app launch. A reconstructed open (`origin = 'backfill'`, migrations 0121 and
 * 0126) is never one: it stands for activity the series missed, so it still counts as earlier
 * activity, but its instant is derived, not a launch the app reported.
 */
function buildLaunchEventSql(rowAlias: string): string {
  return `(${rowAlias}.event_name IN ('app_opened', 'screen_viewed') AND ${rowAlias}.origin <> 'backfill')`;
}

/**
 * Keeps every row except the auth service's own sign-in page rows
 * (`docs/analytics-db-access.md#auth-origin-sign-in-rows`): client rows on `web` with no app version.
 * The web app always sends its version (`sendAnalyticsEventsBatch` in
 * `apps/web/src/api/endpoints/analytics.ts`), while server and backfill rows carry none, hence the
 * origin test. Such a row is neither a launch nor earlier activity, so a sign-up's sign-in page view
 * never disqualifies their first launch.
 */
function buildNonAuthOriginRowSql(rowAlias: string): string {
  return `(${rowAlias}.origin <> 'client' OR ${rowAlias}.platform IS DISTINCT FROM 'web' OR ${rowAlias}.app_version IS NOT NULL)`;
}

/**
 * Join to unfiltered history to avoid a small cohort estimate that can trigger a view scan per
 * actor. Apply the cohort's launch rules so only an eligible launch can supply the group key.
 * Break ties in the platform dimension's order, then prefer an open to a screen view.
 */
function buildAnchorLaunchSql(
  filters: FirstLaunchFilters,
  rangeStartSql: string,
  rangeEndSql: string,
): string {
  return [
    "  SELECT DISTINCT ON (launch.actor_id) launch.actor_id, launch.trust_level, launch.app_version,",
    `    ${buildEventDeviceSql("launch", "launch.device_model")} AS device`,
    "  FROM analytics.product_events_resolved AS launch",
    "  INNER JOIN actor_first_events AS history",
    "    ON history.actor_id = launch.actor_id",
    "    AND launch.occurred_at = history.first_launch_at",
    `  WHERE ${buildLaunchEventSql("launch")}`,
    "    AND launch.platform IN ('ios', 'android', 'web')",
    `    AND ${buildEventPlatformsFilterSql("launch.platform", filters.eventPlatforms)}`,
    `    AND ${buildTrustedActorRowsFilterSql("launch.trust_level")}`,
    `    AND ${buildNonAuthOriginRowSql("launch")}`,
    `    AND launch.occurred_at >= ${rangeStartSql}`,
    `    AND launch.occurred_at < ${rangeEndSql}`,
    "  ORDER BY",
    "    launch.actor_id,",
    "    CASE launch.platform WHEN 'ios' THEN 0 WHEN 'android' THEN 1 ELSE 2 END,",
    "    launch.event_name,",
    "    launch.event_id",
  ].join("\n");
}

type FirstLaunchGroupByDimension = Readonly<{
  keySql: string;
  buildSourceSql: ((
    filters: FirstLaunchFilters,
    rangeStartSql: string,
    rangeEndSql: string,
  ) => string) | null;
}>;

const firstLaunchGroupByDimensions = {
  platform: {
    keySql: [
      "CASE",
      "  WHEN cohort.first_ios_launch_at = cohort.first_launch_at THEN 'ios'",
      "  WHEN cohort.first_android_launch_at = cohort.first_launch_at THEN 'android'",
      "  ELSE 'web'",
      "END",
    ].join("\n"),
    buildSourceSql: null,
  },
  country: {
    keySql: "group_source.country",
    buildSourceSql: (filters) => buildActorConnectionCountryFromMaterializedEventsSql(filters.dateRange),
  },
  language: {
    keySql: "group_source.ui_locale",
    buildSourceSql: (filters) => buildActorAppUiLanguageSql(filters.dateRange, null),
  },
  device: {
    keySql: "group_source.device",
    buildSourceSql: buildAnchorLaunchSql,
  },
  "sign-in-state": {
    keySql: [
      "CASE group_source.trust_level",
      "  WHEN 'guest_client' THEN 'Guest'",
      "  WHEN 'authenticated_client' THEN 'Signed in'",
      "  ELSE group_source.trust_level",
      "END",
    ].join("\n"),
    buildSourceSql: buildAnchorLaunchSql,
  },
  "app-version": {
    keySql: "NULLIF(group_source.app_version, '')",
    buildSourceSql: buildAnchorLaunchSql,
  },
} satisfies Readonly<Record<string, FirstLaunchGroupByDimension>>;

export type FirstLaunchGroupByDimensionId = keyof typeof firstLaunchGroupByDimensions;

type FirstLaunchStudyScope = "scheduled-review" | "review-and-practice";

type FirstLaunchGrouping = Readonly<{ id: FirstLaunchGroupByDimensionId; unresolvedKey: string }>;

/**
 * One row per person whose first-ever trusted event is an app launch on iOS, Android or web on a
 * selected UTC day from `firstLaunchFunnelStartDate` on, reduced in SQL to one row of step counts
 * per group.
 *
 * THE GROUP KEY IS A PROPERTY OF THE PERSON, never of a step: it is computed once per cohort row and
 * every count is taken inside it, so the groups partition the funnel and sum back to it step by
 * step, `maturing_count` included. `None` groups by one literal, so there is one group of everybody
 * and no dimension source is joined at all, and any other dimension joins only the one source its
 * own key reads.
 *
 * - `actor_first_events` makes one pass over trusted history up to the range end and groups it by
 *   actor. The pass reads no cohort, so it costs the same for a week as for a year. A launch is an
 *   `app_opened` or a `screen_viewed` the app reported (`buildLaunchEventSql`): either can be the
 *   first trusted row of a first launch, because a client can queue a screen view ahead of its open.
 *   The auth service's sign-in page rows are dropped from the whole pass (`buildNonAuthOriginRowSql`).
 *   Per actor it keeps the first launch, the first launch on a selected one of the three platforms,
 *   the first launch on iOS and on Android, the first `card_created`, and the first other event,
 *   a reconstructed open included.
 *   `first_launches` then keeps the people whose first launch is on a selected day and on a selected
 *   platform, with no earlier event.
 *   A `card_created` is allowed up to `firstLaunchDemoCardAllowanceSeconds` before the launch, and
 *   nothing else is. The allowance is not simply "any `card_created`": a person whose first activity
 *   was creating cards through the agent API or MCP must not pass as new. Trusted is `buildTrustedActorRowsFilterSql`,
 *   so a marketing-site visit sent through the credential-free collector is not an earlier event.
 *
 * Answers before the first card addition contribute to engagement totals, but a later answer
 * must follow both the first accepted answer and the card addition.
 * Two launches at the same microsecond on different platforms count as a first launch when either
 * platform is selected.
 */
export function buildFirstLaunchFunnelSql(
  filters: FirstLaunchFilters,
  grouping: FirstLaunchGrouping | null,
  studyScope: FirstLaunchStudyScope,
): string {
  return buildFirstLaunchReportSql(filters, grouping, studyScope);
}

export function buildFirstLaunchCohortSql(filters: FirstLaunchFilters, studyScope: FirstLaunchStudyScope): string {
  return buildFirstLaunchReportSql(filters, "cohort-week", studyScope);
}

const windowSql = `INTERVAL '${funnelConversionWindowDays} days'`;

// Without report filters, include every eligible launch through the current UTC day.
function buildFirstLaunchStagesSql(
  filters: FirstLaunchFilters | null,
  studyScope: FirstLaunchStudyScope,
): Readonly<{ ctesSql: string; rangeStartSql: string; rangeEndSql: string }> {
  const range = filters === null ? null : assertValidDateRange(filters.dateRange, firstLaunchFunnelReportLabel);
  const from = range === null ? firstLaunchFunnelStartDate : laterCalendarDate(range.from, firstLaunchFunnelStartDate);
  const toSql = range === null ? "(now() AT TIME ZONE 'UTC')::date" : `${escapeSqlStringLiteral(range.to)}::date`;
  const rangeStartSql = `(${escapeSqlStringLiteral(from)}::date)::timestamp AT TIME ZONE 'UTC'`;
  const rangeEndSql = `(${toSql} + INTERVAL '1 day')::timestamp AT TIME ZONE 'UTC'`;
  const stepWindowEndSql = `(${toSql} + INTERVAL '${funnelConversionWindowDays + 1} days')::timestamp AT TIME ZONE 'UTC'`;
  const launchEventSql = buildLaunchEventSql("resolved");
  const studyStepEventNamesSql = studyScope === "scheduled-review"
    ? "('review_card_revealed', 'review_answered')"
    : "('review_card_revealed', 'practice_card_revealed', 'review_answered', 'practice_answered')";
  const revealEventFilterSql = studyScope === "scheduled-review"
    ? "revealed_event.event_name = 'review_card_revealed'"
    : "revealed_event.event_name IN ('review_card_revealed', 'practice_card_revealed')";
  const buildAnsweredEventFilterSql = studyScope === "scheduled-review"
    ? buildReviewAnsweredEventFilterSql
    : buildStudyAnsweredEventsFilterSql;
  const liveCardCreationSql = "(event.event_name = 'card_created' AND event.origin = 'server')";
  const cardAdditionSourceSql = "event.event_properties->>'source' IN ('ai_chat', 'agent', 'package_import')";

  const ctesSql = [
    // Resolve history once for launch eligibility, study steps and demo recovery. Project the
    // step clock here so neither a short range nor a small cohort causes a rescan per person.
    "trusted_events AS MATERIALIZED (",
    "  SELECT event.actor_id, event.event_id, event.event_name, event.origin, event.platform, event.app_version,",
    "    event.occurred_at, event.server_received_at, event.client_occurred_at, event.subject_user_id, event.workspace_id,",
    "    CASE WHEN event.event_name = 'card_created' THEN event.event_properties->>'source' END AS card_source,",
    "    CASE WHEN event.event_name IN ('card_created', 'card_addition_committed')",
    "      THEN event.event_properties->>'demo_status' END AS demo_status,",
    "    CASE",
    // Live creations can carry an occurrence timestamp from before the write committed.
    `      WHEN ${liveCardCreationSql} AND ${cardAdditionSourceSql}`,
    `        AND event.server_received_at < ${stepWindowEndSql} THEN event.server_received_at`,
    `      WHEN event.event_name IN ${studyStepEventNamesSql}`,
    "        OR (event.event_name = 'screen_viewed' AND event.screen = 'review')",
    "        OR (event.event_name = 'manual_card_saved' AND event.origin = 'client')",
    `        OR (event.event_name = 'card_created' AND event.origin = 'backfill' AND ${cardAdditionSourceSql})`,
    "        OR (event.event_name = 'card_addition_committed' AND event.origin = 'server'",
    "          AND event.event_properties->>'demo_status' = 'non_demo')",
    "        OR (event.event_name = 'card_addition_recovered' AND event.origin = 'backfill'",
    "          AND event.trust_level = 'backfill_derived')",
    "        OR (event.event_name IN ('catalog_deck_installed', 'workspace_package_imported')",
    "          AND event.origin IN ('server', 'backfill')",
    "          AND jsonb_typeof(event.event_properties->'card_count') = 'number'",
    "          AND event.event_properties->'card_count' > '0'::jsonb)",
    "        THEN event.occurred_at",
    "    END AS step_at",
    "  FROM analytics.product_events_resolved AS event",
    "  WHERE event.actor_id IS NOT NULL",
    ...(range !== null && range.to < firstLaunchFunnelStartDate ? ["    AND FALSE"] : []),
    `    AND ${buildTrustedActorRowsFilterSql("event.trust_level")}`,
    `    AND (event.occurred_at < ${stepWindowEndSql}`,
    `      OR (${liveCardCreationSql} AND event.server_received_at < ${stepWindowEndSql}))`,
    "), actor_first_events AS MATERIALIZED (",
    "  SELECT",
    "    resolved.actor_id,",
    `    MIN(resolved.occurred_at) FILTER (WHERE ${launchEventSql}) AS first_launch_at,`,
    "    MIN(resolved.occurred_at) FILTER (",
    `      WHERE ${launchEventSql}`,
    "        AND resolved.platform IN ('ios', 'android', 'web')",
    `        AND ${buildEventPlatformsFilterSql("resolved.platform", filters?.eventPlatforms ?? reviewEventPlatforms)}`,
    "    ) AS first_selected_launch_at,",
    // Only the `platform` group key reads these two: they name which platform the first launch was
    // on, without a second pass over the events to find that one row again.
    "    MIN(resolved.occurred_at) FILTER (",
    `      WHERE ${launchEventSql} AND resolved.platform = 'ios'`,
    "    ) AS first_ios_launch_at,",
    "    MIN(resolved.occurred_at) FILTER (",
    `      WHERE ${launchEventSql} AND resolved.platform = 'android'`,
    "    ) AS first_android_launch_at,",
    "    MIN(resolved.occurred_at) FILTER (WHERE resolved.event_name = 'card_created') AS first_card_created_at,",
    "    MIN(resolved.occurred_at) FILTER (WHERE resolved.event_name <> 'card_created') AS first_other_event_at",
    "  FROM trusted_events AS resolved",
    `  WHERE ${buildNonAuthOriginRowSql("resolved")}`,
    // Durable addition facts can be dated before launch by a device snapshot. They change the
    // evidence for the addition step, not the launch-eligibility history.
    "    AND resolved.event_name NOT IN ('card_addition_committed', 'card_addition_recovered')",
    `    AND resolved.occurred_at < ${rangeEndSql}`,
    "  GROUP BY resolved.actor_id",
    "), first_launches AS MATERIALIZED (",
    "  SELECT history.actor_id, history.first_launch_at, history.first_ios_launch_at, history.first_android_launch_at",
    "  FROM actor_first_events AS history",
    `  WHERE history.first_launch_at >= ${rangeStartSql}`,
    "    AND history.first_selected_launch_at = history.first_launch_at",
    // `first_other_event_at` includes the first launch itself, so equality is "nothing earlier".
    "    AND history.first_other_event_at >= history.first_launch_at",
    "    AND (",
    "      history.first_card_created_at IS NULL",
    `      OR history.first_card_created_at >= history.first_launch_at - INTERVAL '${firstLaunchDemoCardAllowanceSeconds} seconds'`,
    "    )",
    "), cohort AS MATERIALIZED (",
    "  SELECT candidate.actor_id, candidate.first_launch_at, candidate.first_ios_launch_at, candidate.first_android_launch_at",
    "  FROM first_launches AS candidate",
    "  WHERE TRUE",
    ...buildExcludedActorSqlLines("candidate.actor_id::text"),
    ...(filters === null ? [] : [
      `    AND ${buildConnectionCountriesFilterSql("candidate.actor_id::text", filters.connectionCountries, filters.dateRange)}`,
      `    AND ${buildAppUiLanguagesFilterSql("candidate.actor_id::text", filters.appUiLanguages, filters.dateRange)}`,
    ]),
    "), step_events AS MATERIALIZED (",
    "  SELECT",
    "    cohort.actor_id, cohort.first_launch_at,",
    "    step_event.event_id,",
    "    step_event.event_name,",
    "    step_event.step_at,",
    // A synced review may keep its device time, but a manual save uses a corrected clock.
    "    CASE WHEN step_event.event_name = 'manual_card_saved'",
    "      THEN GREATEST(step_event.step_at, step_event.client_occurred_at)",
    "      ELSE step_event.step_at",
    "    END AS ordering_at,",
    // Live and backfilled reviews can have their occurrence time replaced by receipt time.
    "    (step_event.occurred_at <> step_event.server_received_at",
    "      OR step_event.client_occurred_at IS NOT NULL) AS has_occurrence_time",
    "  FROM trusted_events AS step_event",
    "  INNER JOIN cohort",
    "    ON cohort.actor_id = step_event.actor_id",
    "    AND step_event.step_at >= cohort.first_launch_at",
    `    AND step_event.step_at <= cohort.first_launch_at + ${windowSql}`,
    "), review_screens AS MATERIALIZED (",
    "  SELECT screen_event.actor_id, MIN(screen_event.step_at) AS review_screen_at",
    "  FROM step_events AS screen_event",
    "  WHERE screen_event.event_name = 'screen_viewed'",
    "  GROUP BY screen_event.actor_id",
    "), reveals AS MATERIALIZED (",
    "  SELECT revealed_event.actor_id, MIN(revealed_event.step_at) AS revealed_at",
    "  FROM step_events AS revealed_event",
    "  INNER JOIN review_screens AS review_screen",
    "    ON review_screen.actor_id = revealed_event.actor_id",
    "    AND revealed_event.step_at >= review_screen.review_screen_at",
    `  WHERE ${revealEventFilterSql}`,
    "  GROUP BY revealed_event.actor_id",
    "), review_stats AS MATERIALIZED (",
    // Every accepted answer after the reveal is at or after the first one. Only answers
    // with an occurrence time count toward engagement or prove a later return.
    "  SELECT review_event.actor_id, review_event.first_launch_at, MIN(review_event.step_at) AS first_review_at,",
    "    MAX(review_event.step_at) FILTER (WHERE review_event.has_occurrence_time) AS last_timed_review_at,",
    "    COUNT(*) FILTER (WHERE review_event.has_occurrence_time)::int AS review_count,",
    "    COUNT(DISTINCT (review_event.step_at AT TIME ZONE 'UTC')::date)",
    "      FILTER (WHERE review_event.has_occurrence_time)::int AS review_day_count",
    "  FROM step_events AS review_event",
    "  INNER JOIN reveals AS revealed",
    "    ON revealed.actor_id = review_event.actor_id",
    "    AND review_event.step_at >= revealed.revealed_at",
    `  WHERE ${buildAnsweredEventFilterSql("review_event")}`,
    "  GROUP BY review_event.actor_id, review_event.first_launch_at",
    "), observed_card_additions AS MATERIALIZED (",
    "  SELECT actor_id, MIN(ordering_at) AS ordering_at",
    "  FROM step_events",
    "  WHERE event_name IN ('manual_card_saved', 'card_created', 'card_addition_committed', 'card_addition_recovered',",
    "    'catalog_deck_installed', 'workspace_package_imported')",
    "  GROUP BY actor_id",
    "), reviewers_to_recover AS MATERIALIZED (",
    // With an observed addition, recovery only matters if moving it earlier could put a
    // timed answer strictly after both the first review and the addition.
    "  SELECT reviews.actor_id, reviews.first_launch_at, observed.ordering_at AS observed_at",
    "  FROM review_stats AS reviews",
    "  LEFT JOIN observed_card_additions AS observed ON observed.actor_id = reviews.actor_id",
    "  WHERE observed.ordering_at IS NULL",
    "    OR (reviews.last_timed_review_at > reviews.first_review_at",
    "      AND reviews.last_timed_review_at <= observed.ordering_at)",
    "), bounded_card_events AS MATERIALIZED (",
    "  SELECT creation.event_id, creation.event_name, creation.actor_id, creation.subject_user_id,",
    "    creation.workspace_id, creation.occurred_at, creation.server_received_at, creation.demo_status",
    "  FROM trusted_events AS creation",
    "  WHERE (",
    "      (creation.event_name = 'card_created' AND creation.origin IN ('server', 'backfill')",
    "        AND COALESCE(creation.card_source, 'app') = 'app')",
    "      OR (creation.event_name = 'card_addition_committed' AND creation.origin = 'server'",
    "        AND creation.demo_status IN ('demo', 'unknown'))",
    "    )",
    "    AND creation.subject_user_id IS NOT NULL",
    `    AND creation.occurred_at >= ${rangeStartSql} - INTERVAL '${firstLaunchDemoCardAllowanceSeconds} seconds'`,
    `    AND creation.occurred_at < ${stepWindowEndSql}`,
    // Bound the card scan before joining reviewers to avoid rereading history per reviewer.
    "), recoverable_card_events AS MATERIALIZED (",
    "  SELECT creation.*, reviewer.first_launch_at, reviewer.observed_at",
    "  FROM bounded_card_events AS creation",
    "  INNER JOIN reviewers_to_recover AS reviewer ON reviewer.actor_id = creation.actor_id",
    `  WHERE creation.occurred_at >= reviewer.first_launch_at - INTERVAL '${firstLaunchDemoCardAllowanceSeconds} seconds'`,
    `    AND creation.occurred_at <= reviewer.first_launch_at + ${windowSql}`,
    // A recovered addition must beat the observed one to affect the funnel. Its card was created
    // by that cutoff or the end of the first week. Keep every event type recorded in the workspace
    // because a matching demo seed can come from a different event type than the addition.
    "), workspaces_to_recover AS MATERIALIZED (",
    "  SELECT creation.workspace_id,",
    "    ARRAY_AGG(DISTINCT creation.event_name) AS event_names,",
    "    BOOL_OR(creation.demo_status = 'demo') AS has_demo_event,",
    `    MAX(LEAST(creation.first_launch_at + ${windowSql}, creation.observed_at)) FILTER (`,
    "      WHERE (creation.event_name = 'card_created' OR creation.demo_status = 'unknown')",
    "        AND (creation.observed_at IS NULL OR creation.occurred_at < creation.observed_at)",
    "    ) AS last_relevant_card_at",
    "  FROM recoverable_card_events AS creation",
    "  GROUP BY creation.workspace_id",
    "), workspace_cards AS (",
    "  SELECT card.workspace_id, card.card_id, card.created_at, workspace.event_names,",
    "    workspace.has_demo_event, card.metadata ? 'onboardingDemo' AS has_demo_marker,",
    "    card.metadata->'onboardingDemo'->'version' = '1'::jsonb AS marked_demo,",
    "    BOOL_OR(card.metadata->'onboardingDemo'->'version' = '1'::jsonb)",
    "      OVER (PARTITION BY card.workspace_id) AS workspace_has_marked_demo",
    "  FROM workspaces_to_recover AS workspace",
    "  INNER JOIN content.cards AS card ON card.workspace_id = workspace.workspace_id",
    "  WHERE card.created_at <= workspace.last_relevant_card_at",
    `    AND card.created_at < ${stepWindowEndSql}`,
    `    AND (card.created_at >= ${rangeStartSql} OR card.metadata ? 'onboardingDemo')`,
    // A seed outside these card bounds cannot match below. Check for possible seeds during the
    // same card scan before deriving event IDs; the matching seed still needs write provenance.
    "), workspace_card_keys AS MATERIALIZED (",
    "  SELECT card.workspace_id, card.card_id, card.created_at, card.has_demo_marker, card.marked_demo,",
    "    analytics.derive_server_event_id(event.event_name, ARRAY[card.card_id::text]) AS event_id",
    "  FROM workspace_cards AS card",
    "  CROSS JOIN LATERAL unnest(card.event_names) AS event(event_name)",
    "  WHERE card.workspace_has_marked_demo OR card.has_demo_event",
    "), matched_card_creations AS MATERIALIZED (",
    "  SELECT creation.*, card.card_id, card.created_at, card.has_demo_marker, card.marked_demo,",
    "    first_write.replica_id AS original_replica_id",
    "  FROM workspace_card_keys AS card",
    // Match the original workspace because a guest transfer can reinsert the same id into another
    // workspace.
    "  INNER JOIN recoverable_card_events AS creation",
    "    ON creation.workspace_id = card.workspace_id AND creation.event_id = card.event_id",
    // A write after the event receipt cannot establish its provenance. The first retained write
    // can also be the guest transfer itself when the original analytics write was missed.
    "  INNER JOIN LATERAL (",
    "    SELECT change.replica_id, change.recorded_at",
    "    FROM sync.hot_changes AS change",
    "    WHERE change.workspace_id = card.workspace_id",
    "      AND change.entity_type = 'card' AND change.entity_id = card.card_id::text",
    "    ORDER BY change.change_id",
    "    LIMIT 1",
    "  ) AS first_write ON first_write.recorded_at <= creation.server_received_at",
    "  WHERE NOT EXISTS (",
    "    SELECT 1 FROM auth.guest_upgrade_history AS upgrade",
    "    WHERE upgrade.target_workspace_id = card.workspace_id",
    "      AND upgrade.merged_at = first_write.recorded_at",
    "  )",
    "), workspace_demo_seeds AS MATERIALIZED (",
    "  SELECT workspace_id, actor_id, subject_user_id, original_replica_id, MIN(created_at) AS seed_created_at",
    "  FROM matched_card_creations",
    "  WHERE marked_demo OR demo_status = 'demo'",
    "  GROUP BY workspace_id, actor_id, subject_user_id, original_replica_id",
    "), seed_backed_card_creations AS MATERIALIZED (",
    "  SELECT creation.actor_id, creation.card_id, creation.event_name, creation.demo_status, addition.ordering_at",
    "  FROM matched_card_creations AS creation",
    "  INNER JOIN workspace_demo_seeds AS seed",
    "    ON seed.workspace_id = creation.workspace_id",
    "    AND seed.actor_id = creation.actor_id AND seed.subject_user_id = creation.subject_user_id",
    // Two offline installations can both seed an empty workspace for the same account.
    "    AND seed.original_replica_id = creation.original_replica_id",
    "    AND seed.seed_created_at < creation.created_at",
    "  CROSS JOIN LATERAL (SELECT GREATEST(creation.created_at, creation.occurred_at) AS ordering_at) AS addition",
    "  WHERE NOT creation.has_demo_marker",
    "    AND creation.created_at >= creation.first_launch_at",
    `    AND addition.ordering_at <= creation.first_launch_at + ${windowSql}`,
    "), recovered_card_additions AS (",
    "  SELECT creation.actor_id, creation.ordering_at",
    "  FROM seed_backed_card_creations AS creation",
    // A durable fact owns this card's classification and original workspace once it exists.
    "  WHERE creation.demo_status = 'unknown' OR (creation.event_name = 'card_created' AND NOT EXISTS (",
    "      SELECT 1 FROM analytics.product_events AS committed",
    "      WHERE committed.event_id = analytics.derive_server_event_id('card_addition_committed', ARRAY[creation.card_id::text])",
    "  ))",
    "), first_card_additions AS MATERIALIZED (",
    "  SELECT added.actor_id, MIN(added.ordering_at) AS first_addition_ordering_at",
    "  FROM (",
    "    SELECT actor_id, ordering_at FROM observed_card_additions",
    "    UNION ALL",
    "    SELECT actor_id, ordering_at FROM recovered_card_additions",
    "  ) AS added",
    "  GROUP BY added.actor_id",
    "), activations AS MATERIALIZED (",
    "  SELECT reviews.actor_id, reviews.review_count, reviews.review_day_count,",
    "    reviews.last_timed_review_at > GREATEST(reviews.first_review_at, addition.first_addition_ordering_at) AS has_follow_up",
    "  FROM review_stats AS reviews",
    "  INNER JOIN first_card_additions AS addition ON addition.actor_id = reviews.actor_id",
    ")",
  ].join("\n");
  return { ctesSql, rangeStartSql, rangeEndSql };
}

const twoReviewsSql = "activation.has_follow_up AND activation.review_count >= 2";
const twoReviewDaysSql = "activation.has_follow_up AND activation.review_day_count >= 2";
const engagedReturningSql =
  `activation.has_follow_up AND activation.review_count >= ${firstLaunchEngagedReviewThreshold} AND activation.review_day_count >= 3`;

const firstLaunchStepSources = {
  "first-launch": "cohort",
  "review-screen": "review_screens",
  revealed: "reveals",
  "one-review": "review_stats",
  "review-and-card-added": "activations",
  "two-reviews": `activations AS activation WHERE ${twoReviewsSql}`,
  "two-review-days": `activations AS activation WHERE ${twoReviewDaysSql}`,
  "engaged-returning": `activations AS activation WHERE ${engagedReturningSql}`,
} satisfies Record<FirstLaunchFunnelStepId, string>;

export type { FirstLaunchFunnelStepId } from "./firstLaunchProgress";

export function buildFirstLaunchFunnelActorIdsSql(minimumStep: FirstLaunchFunnelStepId): string {
  if (!isFirstLaunchFunnelStepId(minimumStep)) {
    throw new Error(`Unsupported first launch funnel step: ${minimumStep}`);
  }
  const { ctesSql } = buildFirstLaunchStagesSql(null, "review-and-practice");
  return [
    `WITH ${ctesSql}`,
    "SELECT DISTINCT actor_id::text AS actor_id",
    `FROM ${firstLaunchStepSources[minimumStep]}`,
  ].join("\n");
}

const firstLaunchStepJoins = [
  "LEFT JOIN review_screens AS review_screen ON review_screen.actor_id = cohort.actor_id",
  "LEFT JOIN reveals AS revealed ON revealed.actor_id = cohort.actor_id",
  "LEFT JOIN review_stats AS first_review ON first_review.actor_id = cohort.actor_id",
  "LEFT JOIN activations AS activation ON activation.actor_id = cohort.actor_id",
];

const firstLaunchStepConditions = {
  "first-launch": "cohort.actor_id IS NOT NULL",
  "review-screen": "review_screen.review_screen_at IS NOT NULL",
  revealed: "revealed.revealed_at IS NOT NULL",
  "one-review": "first_review.first_review_at IS NOT NULL",
  "review-and-card-added": "activation.actor_id IS NOT NULL",
  "two-reviews": twoReviewsSql,
  "two-review-days": twoReviewDaysSql,
  "engaged-returning": engagedReturningSql,
} satisfies Record<FirstLaunchFunnelStepId, string>;

function buildFirstLaunchCountsSql(inRangeSql: string): ReadonlyArray<string> {
  const count = (condition: string): string => `COUNT(*) FILTER (WHERE ${inRangeSql} AND ${condition})::int`;
  return [
    ...firstLaunchFunnelStepIds.map((id) => (
      `  ${count(firstLaunchStepConditions[id])} AS ${id.replaceAll("-", "_")}_count,`
    )),
    `  ${count(`cohort.first_launch_at + ${windowSql} > now()`)} AS maturing_count`,
  ];
}

export function buildAdminFirstLaunchSnapshotsSql(dateRange: AnalyticsDateRange): string {
  const { from, to } = assertValidDateRange(dateRange, firstLaunchFunnelReportLabel);
  const { ctesSql } = buildFirstLaunchStagesSql(null, "review-and-practice");
  // Only the totals roll forward. Users retains earlier launches and their full conversion windows.
  return [
    `WITH ${ctesSql}`,
    "SELECT",
    `  ${escapeSqlStringLiteral(ungroupedFirstLaunchGroupKey)}::text AS group_key,`,
    "  COALESCE(json_agg(json_build_object('actorId', cohort.actor_id::text, 'highestStep', CASE",
    ...[...firstLaunchFunnelStepIds].reverse().map((id) => (
      `    WHEN ${firstLaunchStepConditions[id]} THEN ${escapeSqlStringLiteral(id)}`
    )),
    "  END)), '[]'::json) AS actors,",
    ...buildFirstLaunchCountsSql("cohort.in_range"),
    "FROM (",
    "  SELECT actor_id, first_launch_at, (first_launch_at AT TIME ZONE 'UTC')::date",
    `    BETWEEN ${escapeSqlStringLiteral(from)}::date AND ${escapeSqlStringLiteral(to)}::date AS in_range`,
    "  FROM cohort",
    ") AS cohort",
    ...firstLaunchStepJoins,
  ].join("\n");
}

function buildFirstLaunchReportSql(
  filters: FirstLaunchFilters,
  grouping: FirstLaunchGrouping | "cohort-week" | null,
  studyScope: FirstLaunchStudyScope,
): string {
  const { ctesSql, rangeStartSql, rangeEndSql } = buildFirstLaunchStagesSql(filters, studyScope);
  const isWeeklyCohort = grouping === "cohort-week";
  const dimension = grouping === null || isWeeklyCohort ? null : {
    ...firstLaunchGroupByDimensions[grouping.id],
    unresolvedKey: grouping.unresolvedKey,
  };
  // `::text` on both branches, deliberately rather than by default: the key is also the `GROUP BY`
  // target and is read back as a string, so nothing here depends on how Postgres resolves the type
  // of a bare literal or of a `COALESCE` over one.
  const groupKeySql = dimension === null
    ? `${escapeSqlStringLiteral(ungroupedFirstLaunchGroupKey)}::text`
    : `COALESCE(${dimension.keySql}, ${escapeSqlStringLiteral(dimension.unresolvedKey)})::text`;
  const groupSourceSql = dimension?.buildSourceSql?.(filters, rangeStartSql, rangeEndSql);
  const reportBucketsSql = isWeeklyCohort ? `${buildReportBucketsCteSql("week", filters.dateRange)}, ` : "";

  return [
    `WITH ${reportBucketsSql}${ctesSql}`,
    // A one-row cohort estimate can otherwise repeat the country aggregate or launch
    // tie-breaking for every person.
    ...(groupSourceSql === undefined ? [] : [", group_source AS MATERIALIZED (", groupSourceSql, ")"]),
    "SELECT",
    isWeeklyCohort ? `  ${buildReportBucketColumnsSql("report_buckets")},` : `  ${groupKeySql} AS group_key,`,
    ...buildFirstLaunchCountsSql("TRUE"),
    ...(isWeeklyCohort ? [
      "FROM report_buckets",
      `LEFT JOIN cohort ON report_buckets.bucket_date = ${buildReportBucketSql("week", "cohort.first_launch_at AT TIME ZONE 'UTC'")}`,
    ] : ["FROM cohort"]),
    ...firstLaunchStepJoins,
    ...(groupSourceSql === undefined ? [] : ["LEFT JOIN group_source ON group_source.actor_id = cohort.actor_id"]),
    ...(isWeeklyCohort ? [
      "GROUP BY report_buckets.bucket_date, report_buckets.selected_from, report_buckets.selected_to",
      "ORDER BY report_buckets.bucket_date",
    ] : ["GROUP BY group_key"]),
  ].join("\n");
}

export function buildDefaultFirstLaunchFunnelSql(
  dateRange: AnalyticsDateRange,
  studyScope: FirstLaunchStudyScope,
): string {
  return buildFirstLaunchFunnelSql({
    dateRange,
    eventPlatforms: reviewEventPlatforms,
    connectionCountries: [],
    appUiLanguages: [],
  }, null, studyScope);
}

function getFirstLaunchReportRows(response: ReportQueryResponse): ReadonlyArray<AdminQueryRow> {
  if (response.resultSets.length !== 1) {
    throw new Error(
      `${firstLaunchFunnelReportLabel} must return exactly one result set. Got ${response.resultSets.length}.`,
    );
  }

  return response.resultSets[0]?.rows ?? [];
}

function parseFirstLaunchFunnelCounts(row: AdminQueryRow): FirstLaunchFunnelCounts {
  const count = (fieldName: string): number => (
    toInteger(row[fieldName] ?? null, firstLaunchFunnelReportLabel, fieldName)
  );
  return {
    firstLaunchCount: count("first_launch_count"),
    reviewScreenCount: count("review_screen_count"),
    revealedCount: count("revealed_count"),
    oneReviewCount: count("one_review_count"),
    reviewAndCardAddedCount: count("review_and_card_added_count"),
    twoReviewsCount: count("two_reviews_count"),
    twoReviewDaysCount: count("two_review_days_count"),
    engagedReturningCount: count("engaged_returning_count"),
    maturingCount: count("maturing_count"),
  };
}

export function parseFirstLaunchFunnelReport(response: ReportQueryResponse): FirstLaunchFunnelReport {
  return {
    generatedAtUtc: response.executedAtUtc,
    groups: getFirstLaunchReportRows(response).map((row) => ({
      key: assertIsString(row.group_key ?? null, firstLaunchFunnelReportLabel, "group_key"),
      ...parseFirstLaunchFunnelCounts(row),
    })),
  };
}

export function parseFirstLaunchCohortReport(response: ReportQueryResponse): FirstLaunchCohortReport {
  return {
    generatedAtUtc: response.executedAtUtc,
    weeks: getFirstLaunchReportRows(response).map((row) => {
      const bucket = parseReportBucket(row, firstLaunchFunnelReportLabel);
      return {
        bucket,
        coveredRange: bucket.to < firstLaunchFunnelStartDate
          ? null
          : { from: laterCalendarDate(bucket.from, firstLaunchFunnelStartDate), to: bucket.to },
        ...parseFirstLaunchFunnelCounts(row),
      };
    }),
  };
}
