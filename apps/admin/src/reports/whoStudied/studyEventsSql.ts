import type { ProductEventDeviceType, ReviewEventPlatform } from "../../adminApi";
import { breakdownUnknownValue } from "../../charts/stackedBreakdownChart";
import type { AnalyticsDateRange } from "../../filters/analyticsFilters";
import { buildExcludedActorSqlLines, buildTrustedActorRowsFilterSql } from "../../filters/filterSql";
import { escapeSqlStringLiteral } from "../../sql";
import { dataTablePageSize } from "../../table/dataTableModel";
import { buildSeriesRankCtesSql } from "../levelOneMetrics/breakdownQuery";
import { buildEventDeviceSql } from "../levelOneMetrics/deviceBreakdownQuery";
import { studyModeLabels, type StudyMode } from "../levelOneMetrics/levelOneMetricsUrl";
import { buildRangeStudyEventsSql } from "../levelOneMetrics/meaningfulActivitySql";
import { buildReportBucketColumnsSql, buildReportBucketsCteSql, type ReportPeriod } from "../levelOneMetrics/reportPeriod";
import { assertValidDateRange } from "../reportValues";
import { buildLastAppOpenVersionPeopleCtesSql } from "../whoOpenedTheApp/appOpenActivitySql";

export type StudyEventColumn = "actions" | "ratings";
export type StudyEventSelection = Readonly<{
  mode: StudyMode;
  period: ReportPeriod;
  eventPlatforms: ReadonlyArray<ReviewEventPlatform>;
  eventDeviceTypes: ReadonlyArray<ProductEventDeviceType>;
  appVersions: ReadonlyArray<string>;
}>;

const sources = [
  { column: "actions", mode: "review", kind: "Show answer", predicate: "events.event_name = 'review_card_revealed'" },
  { column: "actions", mode: "practice", kind: "Show answer", predicate: "events.event_name = 'practice_card_revealed'" },
  { column: "actions", mode: "review", kind: "Later", predicate: "events.event_name = 'review_deferred' AND events.event_properties ->> 'mode' = 'review'" },
  { column: "actions", mode: "practice", kind: "Later", predicate: "events.event_name = 'review_deferred' AND events.event_properties ->> 'mode' = 'practice'" },
  { column: "ratings", mode: "review", kind: "Rating", predicate: "events.event_name = 'review_answered'" },
  { column: "ratings", mode: "practice", kind: "Rating", predicate: "events.event_name = 'practice_answered'" },
] as const;

export type EventKind = (typeof sources)[number]["kind"];

export function selectedSources(column: StudyEventColumn, mode: StudyMode) {
  return sources.filter((source) => source.column === column && (mode === "all" || source.mode === mode))
    .map((source) => ({ ...source, label: `${studyModeLabels[source.mode]} · ${source.kind}` }));
}

function eventRowsSql(predicate: string, cutoffSql: string): string {
  return `FROM analytics.product_events_resolved AS events
    WHERE events.actor_id IS NOT NULL AND ${buildTrustedActorRowsFilterSql("events.trust_level")}
      AND events.ingested_at <= ${cutoffSql}
      AND (${predicate})`;
}

export function buildStudyEventCtesSql(
  column: StudyEventColumn,
  dateRange: AnalyticsDateRange,
  selection: StudyEventSelection,
  cutoff: string | null,
): string {
  const { mode, period, eventPlatforms, eventDeviceTypes, appVersions } = selection;
  const range = assertValidDateRange(dateRange, "Study events");
  const selected = selectedSources(column, mode);
  const cutoffSql = cutoff === null ? "statement_timestamp()" : `${escapeSqlStringLiteral(cutoff)}::timestamptz`;
  const rows = eventRowsSql(selected.map(({ predicate }) => `(${predicate})`).join(" OR "), cutoffSql);
  // A separate indexed first event per source keeps a missing mode distinct from a measured zero.
  const history = selected.map(({ label, predicate }) => `(${escapeSqlStringLiteral(label)}, (
    SELECT (events.occurred_at AT TIME ZONE 'UTC')::date
    ${eventRowsSql(predicate, cutoffSql)}
    ORDER BY events.occurred_at
    LIMIT 1
  ))`).join(",\n  ");
  const versions = appVersions.length === 0
    ? ""
    : `, ${buildLastAppOpenVersionPeopleCtesSql(period, range, eventPlatforms, eventDeviceTypes, appVersions)}`;
  return `source_history(label, first_day) AS (
  VALUES ${history}
), report_buckets AS (
  WITH ${buildReportBucketsCteSql(period, range)}
  SELECT bucket_date, selected_to, first_day <= selected_to AS measured,
    CASE WHEN first_day BETWEEN selected_from AND selected_to THEN first_day ELSE selected_from END AS selected_from
  FROM report_buckets CROSS JOIN (SELECT MIN(first_day) AS first_day FROM source_history) AS coverage
), range_events AS MATERIALIZED (
  SELECT actor_id, bucket_date, event_name, platform, os_name, device_type, device_model
  FROM (
    ${buildRangeStudyEventsSql(rows, period, range, eventPlatforms, eventDeviceTypes)}
${buildExcludedActorSqlLines("events.actor_id::text").join("\n")}
  ) AS eligible
)${versions}, measured_events AS MATERIALIZED (
  SELECT events.*, event_name = 'review_deferred' AS later
  FROM range_events AS events${versions === "" ? "" : "\n  JOIN app_version_people USING (bucket_date, actor_id)"}
), person_counts AS (
  SELECT bucket_date, actor_id AS dimension_value, COUNT(*) AS value_count, COUNT(*) FILTER (WHERE later) AS later_count
  FROM measured_events
  GROUP BY bucket_date, actor_id
), person_totals AS (
  SELECT dimension_value, SUM(value_count) AS total, SUM(later_count) AS later
  FROM person_counts
  GROUP BY dimension_value
)`;
}

export function buildPeoplePageSql(page: number): string {
  if (!Number.isSafeInteger(page) || page < 0) throw new Error(`Invalid study events page: ${page}`);
  // Identity merges, late commits and last-open version changes can still revise pre-cutoff totals.
  return `SELECT
  (SELECT md5(COALESCE(string_agg(t::text, ',' ORDER BY dimension_value), '')) FROM person_totals AS t) AS people_revision,
  COALESCE(json_agg(page ORDER BY page.total DESC, page.dimension_value), '[]'::json) AS people_page
FROM (
  SELECT totals.*, actor_email.email
  FROM (
    SELECT *, COUNT(*) OVER () AS people
    FROM person_totals
    ORDER BY total DESC, dimension_value
    LIMIT ${dataTablePageSize} OFFSET ${page * dataTablePageSize}
  ) AS totals
  LEFT JOIN (
    SELECT pg_catalog.lower(settings.user_id) AS actor_id, MIN(NULLIF(btrim(settings.email), '')) AS email
    FROM org.user_settings AS settings
    GROUP BY pg_catalog.lower(settings.user_id)
  ) AS actor_email ON actor_email.actor_id = totals.dimension_value
) AS page`;
}

export function buildStudyEventsSql(ctes: string): string {
  const device = `CASE WHEN platform = 'agent' THEN 'Agent API'
    ELSE COALESCE(${buildEventDeviceSql("events", "events.device_model")}, ${escapeSqlStringLiteral(breakdownUnknownValue)}) END`;
  return `WITH ${ctes}, ${buildSeriesRankCtesSql("person_counts", "SUM(value_count)", "person_series")}, category_counts AS (
  SELECT bucket_date, dimension, series_value, COUNT(*) AS series_count, COUNT(*) FILTER (WHERE later) AS later_count
  FROM measured_events AS events
  CROSS JOIN LATERAL (VALUES
    ('platform', COALESCE(platform, 'unattributed')),
    ('device', ${device})
  ) AS categories(dimension, series_value)
  GROUP BY bucket_date, dimension, series_value
), chart_counts AS (
  SELECT bucket_date, 'person' AS dimension, series_value, series_rank,
    SUM(value_count) AS series_count, SUM(later_count) AS later_count
  FROM person_series
  GROUP BY bucket_date, series_value, series_rank
  UNION ALL
  SELECT bucket_date, dimension, series_value, DENSE_RANK() OVER (PARTITION BY dimension ORDER BY series_value),
    series_count, later_count
  FROM category_counts
), bucket_counts AS (
  SELECT bucket_date, json_agg(counts) AS series
  FROM chart_counts AS counts
  GROUP BY bucket_date
), first_page AS MATERIALIZED (
  ${buildPeoplePageSql(0)}
)
SELECT ${buildReportBucketColumnsSql("buckets")},
  to_char((now() AT TIME ZONE 'UTC')::date, 'YYYY-MM-DD') AS today,
  buckets.measured IS TRUE AS measured, COALESCE(bucket_counts.series, '[]'::json) AS series,
  CASE WHEN buckets.bucket_date = (SELECT MIN(bucket_date) FROM report_buckets)
    THEN (SELECT json_object_agg(label, first_day) FROM source_history) END AS history,
  statement_timestamp()::text AS cutoff, first_page.people_revision, first_page.people_page
FROM report_buckets AS buckets
LEFT JOIN bucket_counts USING (bucket_date)
LEFT JOIN first_page ON buckets.bucket_date = (SELECT MIN(bucket_date) FROM report_buckets)
ORDER BY buckets.bucket_date`;
}
